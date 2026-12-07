# Optional sign-in for ShareDrop

Open the same transfer screen at `/` for guests and members. Keep same-account discovery and private realtime for members. Guests use confirmed, expiring QR/code pairing only; neither a shared guest roster nor guessed network proximity constitutes permission. Pairing is not file consent. Files never enter the node.

## Approaches

Dropping the member check alone would give strangers a shared identity or require opening member channels. Instead, keep the member transport and deliver guest events through a ticket-checked, bounded, short-lived mailbox. This adds a polling interval but no public WebSocket channels, dependencies or cloud services. Reuse the same pairing and WebRTC client in both modes.

## Implementation and verification

1. Split guest and member authorization at the session boundary. Add anonymous issuance/guess limits shared across devices; rotate tickets and isolate temporary guest credentials from member storage.
2. Render the same screen; keep Holm Sign in optional. Never carry a guest link into a member identity.
3. Exercise isolation, expiry, revocation and quota limits at the handler. Test an accepted and a declined transfer with independent browser contexts in all three guest/member combinations, including real downloaded bytes. Validate the package locally. A live update is separate from these checks.
