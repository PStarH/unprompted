# Permission and regrant notes for the integrated candidate

This is an uncommitted review candidate, not an upgrade/release instruction.
No account, provider, monetary permission or saved user grant was changed by this
audit. Test grants belong only to disposable local/mock workspaces.

## Existing 125 / identity / money contracts

- Old platform grants lacking an explicit transfer classification are treated as
  **unknown**, not silently promoted to nonfinancial. If unattended nonfinancial
  operations are intended, the user must review and explicitly authorize the
  exact connected account, supported methods, path prefix and task/project scope.
- A paid platform contract additionally needs explicit financial confirmation,
  an existing user-issued monetary lease and exact amount/currency pointers.
  A missing price is not zero. Quotes bind current grant version, target, scope,
  currency and amount; reconnecting is not permission to spend.
- MCP connection/account/tool identities retain their existing 126/130 checks.
  Changed identities or revoked/expired permissions must be reviewed afresh;
  don't migrate broad grants or assume an old confirmation covers a new target.
- The 127a inactivity correction avoids treating null task IDs on workspace/time
  leases as inactive tasks. It does not establish complete paid-dispatch/127b
  acceptance and does not widen any limit or approval.

## Safe operator recovery (human approval still required)

Back up the workspace and verify the current connection/account. Review visible
repair feedback; restore the intended account/scopes only through the normal
user-authorized connection flow. Review or revoke obsolete grants before a new
scoped confirmation; never blindly reuse or relabel them. If an external result
is unknown, reconcile/read back before retrying. A simulated recovery or timing
is not evidence that a real user can recover in less than five minutes.

For Gmail Pub/Sub setup, existing resources must have the expected owner label
and subscriptions must reference the expected topic, including create-409 races.
Unrelated resources are not adopted or repaired automatically. An administrator
must verify ownership/provision the intended resources or choose a separate
namespace; the audit makes no IAM, billing or provider changes.
