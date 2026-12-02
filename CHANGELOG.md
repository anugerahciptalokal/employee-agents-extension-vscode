# Changelog

## v0.1.25

- Added automatic WebSocket reconnect with exponential backoff on transient HTTP 5xx / server restart responses.
- Added 20-second ping/pong heartbeat to detect and recover from half-open connections without reloading VS Code.
- Updated manual Refresh action to reconnect both workspace sync and IDE Bridge sockets.
