# QR login

Five operations named after their DSL files complete the existing QR status/cancel group. Business transitions and authorization are JSON Fragments. Host configuration `LARK_AUTH_QR_AUTHORIZE_URL` is a trusted HTTPS frontend URL without user information/query/fragment. Missing configuration disables creation; the frontend page is outside this backend delivery.

The browser-bound login/admin Flow must be fresh. QR lifetime is at most 120 seconds and never exceeds the Flow. Secrets are 32 random bytes; only SHA-256 is stored. Secret payload uses the URL fragment; receipts never replay the secret. Refresh atomically cancels unconsumed predecessors.

Scan claims exactly one current account/session. Approve snapshots its epoch and time. Consume rechecks the original browser, source session and its actual browser or managed native device, tenant/member, current policy and epoch on the owning connection. Locks follow tenant, sorted browser IDs, Flow, account/session, QR. The single candidate is valid only with its exact persisted consumed QR snapshot. Audit, receipt and proof commit together. No endpoint except AUTH_COMPLETE issues the login cookie. Privileged assurance is re-evaluated and never inherited from the authorizer.

Auth declares no WS frames. This group reuses auth.delivery for new-device notices on the actual Worker; it introduces no Job kind. Controlled providers are not vendor sandbox validation.

Scan/approve/reject accept either the original H5 Cookie/CSRF/Origin/account selector or a current opaque Native Bearer. Mixed credentials are rejected. Native authorization rechecks device status, registered client/platform, epoch, access token and session policy. It never fabricates a source browser; consume locks only the target browser for a native source. H5 keeps sorted source/target browser locking. Both transports share the same QR business Fragments.
