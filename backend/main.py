from __future__ import annotations

import hmac
import json
import os
import re
import sys
import time
from collections import defaultdict, deque
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager, suppress
from pathlib import Path

from dotenv import load_dotenv

try:
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    sys.stderr.reconfigure(encoding="utf-8", errors="replace")
except Exception:
    pass

_BACKEND_DIR = Path(__file__).resolve().parent
_ENV_FILE = _BACKEND_DIR / ".env"
load_dotenv(_ENV_FILE)
load_dotenv()
if not os.getenv("OPENAI_API_KEY", "").strip():
    load_dotenv(_ENV_FILE, override=True)

from fastapi import Depends, FastAPI, Header, HTTPException
from fastapi.middleware.cors import CORSMiddleware

from chat_answer import ChatAnswerRequest, answer_public_chat
from chat_intent import ChatIntentRequest, classify_chat_intent
from schemas import HealthResponse
from setup_check import setup_status
from telegram_bot import (
    ChatStore,
    UpdateLedger,
    answer_for,
    booking_reply,
    register_webhook,
    send_message,
    webhook_authorized,
)

RATE_WINDOW_SEC = 60
_rate_hits: dict[str, deque[float]] = defaultdict(deque)


def _chat_intent_secret() -> str:
    return os.getenv("CHAT_INTENT_API_SECRET", "").strip()


_REQUEST_ID = re.compile(r"^[A-Za-z0-9_.:-]{1,120}$")


def _log_chat(request_id: str | None, status: int, source: str) -> None:
    raw = (request_id or "").strip()
    safe_id = raw if _REQUEST_ID.fullmatch(raw) else "none"
    choice = "openai" if source == "openai" else "rules"
    print(json.dumps({"id": safe_id, "status": status, "source": choice}, separators=(",", ":")), flush=True)


def cors_origins() -> list[str]:
    extra = os.getenv("CORS_ORIGINS", "")
    return [item.strip() for item in extra.split(",") if item.strip()]


def _log_openai_key_status() -> None:
    configured = bool(os.getenv("OPENAI_API_KEY", "").strip())
    print(f"OPENAI_API_KEY configured: {str(configured).lower()}")


def _secret_matches(given: str | None, expected: str) -> bool:
    incoming = (given or "").encode("utf-8")
    wanted = expected.encode("utf-8")
    if len(incoming) != len(wanted):
        hmac.compare_digest(wanted, wanted)
        return False
    return hmac.compare_digest(incoming, wanted)


def require_chat_intent_secret(
    x_api_secret: str | None = Header(default=None, alias="x-api-secret"),
    x_request_id: str | None = Header(default=None, alias="x-request-id"),
) -> None:
    expected = _chat_intent_secret()
    if len(expected) < 16 or not _secret_matches(x_api_secret, expected):
        _log_chat(x_request_id, 401, "rules")
        raise HTTPException(status_code=401, detail="Unauthorized")


@asynccontextmanager
async def lifespan(_app: FastAPI) -> AsyncIterator[None]:
    _log_openai_key_status()
    register_webhook()
    yield


app = FastAPI(
    title="Արի Գնանք Chat Backend",
    version="1.0.0",
    lifespan=lifespan,
    docs_url=None,
    redoc_url=None,
    openapi_url=None,
)

app.add_middleware(
    CORSMiddleware,
    allow_origins=cors_origins(),
    allow_credentials=False,
    allow_methods=["*"],
    allow_headers=["*"],
)


@app.get("/")
def health_check() -> dict[str, str]:
    return {"status": "ok", "message": "Backend is running"}


@app.get("/health", response_model=HealthResponse)
def health() -> HealthResponse:
    return HealthResponse(status="ok")


@app.get("/health/setup")
def health_setup() -> dict[str, object]:
    """Which settings are present and whether the database has what this version needs."""
    return setup_status()


@app.post("/api/chat-intent", dependencies=[Depends(require_chat_intent_secret)])
def chat_intent(
    body: ChatIntentRequest,
    x_request_id: str | None = Header(default=None, alias="x-request-id"),
) -> dict[str, str | int | None]:
    now = time.monotonic()
    bucket = _rate_hits["chat-intent"]
    while bucket and now - bucket[0] > RATE_WINDOW_SEC:
        bucket.popleft()
    if len(bucket) >= 60:
        _log_chat(x_request_id, 429, "rules")
        raise HTTPException(status_code=429, detail="Too many requests")
    bucket.append(now)
    try:
        result = classify_chat_intent(body)
    except Exception:
        _log_chat(x_request_id, 502, "rules")
        raise HTTPException(status_code=502, detail="Chat intent failed.") from None
    _log_chat(x_request_id, 200, "openai")
    return result.model_dump()


@app.post("/api/chat-answer", dependencies=[Depends(require_chat_intent_secret)])
def chat_answer(
    body: ChatAnswerRequest,
    x_request_id: str | None = Header(default=None, alias="x-request-id"),
) -> dict:
    now = time.monotonic()
    bucket = _rate_hits["chat-answer"]
    while bucket and now - bucket[0] > RATE_WINDOW_SEC:
        bucket.popleft()
    if len(bucket) >= 60:
        _log_chat(x_request_id, 429, "rules")
        raise HTTPException(status_code=429, detail="Too many requests")
    bucket.append(now)
    try:
        result = answer_public_chat(body)
    except Exception:
        _log_chat(x_request_id, 502, "rules")
        raise HTTPException(status_code=502, detail="Chat answer failed.") from None
    _log_chat(x_request_id, 200, "openai")
    return result


def _own_contact_phone(message: dict | None) -> str | None:
    """A phone shared with the contact button, only when it is the sender's own number."""
    if not isinstance(message, dict) or not isinstance(message.get("contact"), dict):
        return None
    contact = message["contact"]
    sender = message.get("from") if isinstance(message.get("from"), dict) else {}
    if contact.get("user_id") is None or contact.get("user_id") != sender.get("id"):
        return None
    phone = contact.get("phone_number")
    return phone if isinstance(phone, str) and phone.strip() else None


_telegram_updates = UpdateLedger()
_telegram_chats = ChatStore()


@app.post("/api/telegram/webhook")
def telegram_webhook(
    update: dict,
    x_telegram_bot_api_secret_token: str | None = Header(default=None, alias="X-Telegram-Bot-Api-Secret-Token"),
) -> dict[str, bool]:
    if not webhook_authorized(x_telegram_bot_api_secret_token):
        raise HTTPException(status_code=401, detail="Unauthorized")
    update_id = update.get("update_id") if isinstance(update, dict) else None
    if not isinstance(update_id, int) or update_id < 0:
        raise HTTPException(status_code=422, detail="Incomplete update.")
    if not _telegram_updates.once(update_id):
        return {"ok": True}
    message = update.get("message") if isinstance(update.get("message"), dict) else None
    chat = message.get("chat") if isinstance(message, dict) and isinstance(message.get("chat"), dict) else None
    text = message.get("text") if isinstance(message, dict) and isinstance(message.get("text"), str) else ""
    chat_id = chat.get("id") if isinstance(chat, dict) else None
    if chat.get("type") != "private" if isinstance(chat, dict) else True:
        return {"ok": True}
    contact_phone = _own_contact_phone(message)
    if not isinstance(chat_id, int) or not (text.strip() or contact_phone):
        return {"ok": True}
    memory = _telegram_chats.get(chat_id)
    try:
        flow = booking_reply(memory, text.strip()[:500], contact_phone, chat_id)
        if flow is not None:
            reply, keyboard = flow
            _telegram_chats.save(chat_id)
            send_message(chat_id, reply, memory.choices, keyboard or None, can_book=bool(memory.selected))
            print(json.dumps({"update": update_id, "status": 200, "source": "booking"}, separators=(",", ":")), flush=True)
            return {"ok": True}
        if not text.strip():
            return {"ok": True}
        reply, source = answer_for(memory, text.strip()[:500], chat_id)
        _telegram_chats.save(chat_id)
        send_message(chat_id, reply, memory.choices, can_book=bool(memory.selected))
        print(json.dumps({"update": update_id, "status": 200, "source": source}, separators=(",", ":")), flush=True)
    except Exception:
        print(json.dumps({"update": update_id, "status": 200, "source": "rules"}, separators=(",", ":")), flush=True)
        with suppress(Exception):
            send_message(chat_id, "Չաթը հիմա չկարողացավ պատասխանել։ Կարող ես բացել կատալոգը։")
    return {"ok": True}
