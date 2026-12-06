"""Forbid other pages from framing the Web UI.

The UI performs consequential actions (approve, reset, submit), so a page that
embeds it in an invisible iframe while the operator's port-forward is open
could overlay its own controls and capture clicks meant for it. Every response
declares that no ancestor may frame it; browsers then refuse to render the UI
inside any other page. X-Frame-Options covers engines that predate
frame-ancestors.
"""

from starlette.types import ASGIApp, Message, Receive, Scope, Send

FRAME_GUARD_HEADERS = (
    (b"content-security-policy", b"frame-ancestors 'none'"),
    (b"x-frame-options", b"DENY"),
)


class FrameGuardMiddleware:
    """Add anti-framing headers to every HTTP response."""

    def __init__(self, app: ASGIApp):
        self.app = app

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return

        async def send_with_headers(message: Message) -> None:
            if message["type"] == "http.response.start":
                headers = list(message.get("headers") or [])
                headers.extend(FRAME_GUARD_HEADERS)
                message = {**message, "headers": headers}
            await send(message)

        await self.app(scope, receive, send_with_headers)
