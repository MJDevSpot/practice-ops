# Client portal

A second front door on the same data, for client contacts. It shows a client only what a person at Example Co has shared.

## What a client can do

- See the tasks shared with them on their project, grouped by the project's stages, with what is waiting on them.
- See the agreement: its name, dates and lines with quantities. Never prices.
- Add a request to the backlog. It becomes a task in the Backlog stage that they and Example Co can both see.

Nothing else. No comments, no file uploads, no editing, in this version.

## How it is kept separate

1. **A contact is not a user.** Portal access is a `PortalAccess` record tying one contact to one project. Contacts
   hold no permissions and cannot reach a staff screen or the staff MCP endpoint.
2. **Its own service layer.** `src/portal/service.ts` takes a `PortalCtx`, not a `Ctx`. No staff function accepts
   one, so time, cost, the close, the bank and the record verbs cannot be called from the portal.
3. **Its own project list.** Every operation checks the project against the contact's access and the contact's
   account, and answers "not found" for anything else.
4. **The client projection.** Task data comes only from `clientProjection` in `src/domain/client-view.ts`: tasks
   marked Client, a fixed list of fields.
5. **Its own host.** With `OPS_PORTAL_HOST` set, that host serves only `/portal` and sign-in, and every other host
   answers 404 for `/portal`.

`tests/portal.test.ts` signs in as a contact, calls every operation, and fails the build if an internal field, an
internal string, a price or another client's Id appears.

Not built: a separate database role limited to client-safe views (planned as a further layer), client comments,
invitation emails, and an agent endpoint for clients.

## Giving someone access

On the project page, under Client portal access, press Give access next to a contact and confirm. The contact needs an
email that no other contact and no Example Co user has. They sign in with that email; the first sign-in links their sign-in
to the contact, and after that the link, not the email, identifies them. Remove access on the same screen; it takes
effect on their next page load.

Requests typed by a client are data. They are shown to staff as the client's words and are never treated as
instructions by an agent.
