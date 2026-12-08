# Foliome 1.0.25

Codex Exec 0.167.0 can discover and call the three preparation tools (`current_task`, `snapshot`, and `readText`) under the existing Codex approval settings. The tools advertise that they are read-only. Discovery accepts standard MCP progress metadata, and tool calls also accept the transport metadata sent by Codex Exec. Foliome validates and discards that metadata at the channel and applies its existing authorization checks to each call.

This release installs as a regular app update on the v1.0.24 trusted base.
