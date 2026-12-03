# donedone-mcp

A local, read-only MCP server for Codex that retrieves issues from one DoneDone Classic project on `utcle.mydonedone.com`.

## Set up on macOS

1. In DoneDone Classic, open **View Profile → API Token**. In macOS **Keychain Access**, select **login** and press **⌘N**. Use `DoneDone MCP` as the item name, `donedone-mcp` as the account name, and your Classic API token as the password. If you set up this item earlier, check that its password is the token from the UTCLE Classic profile.
2. List the projects from Terminal. Replace `YOUR_CLASSIC_USERNAME` with the username you use to sign in at `utcle.mydonedone.com`. Paste the Classic API token at curl's password prompt.

   ```sh
   curl --disable -sS --fail-with-body --basic --user 'YOUR_CLASSIC_USERNAME' \
     --proto-default https 'utcle.mydonedone.com/issuetracker/api/v2/projects.json'
   ```

   Find your project by `title` and copy its numeric `id`. [DoneDone Classic API reference](https://s3.amazonaws.com/donedone-classic-docs/api-2.0.html)

3. Install dependencies with Node.js 22 or newer and copy the example configuration from the repository root.

   ```sh
   npm ci
   cp -n donedone.example.json donedone.local.json
   ```

   In `donedone.local.json`, set `project_id` to the quoted project ID and `username` to your Classic sign-in username. If you have a config from the DoneDone 2 setup, remove `account_id` and replace `email` with `username`. The local file is ignored by Git.

4. Register the server from the repository root if needed, then start a new Codex chat. If macOS prompts to let `security` access the Keychain item, allow access to that item.

   ```sh
   codex mcp add donedone -- "$(command -v node)" "$PWD/server.mjs"
   codex mcp get donedone
   ```

## Tools

- `search_tasks` takes an optional `search_term` and a one-based `page`. It lists up to 50 issues per page. Classic supplies paginated issue lists, and the server filters those lists by case-insensitive title substring or exact issue number before paginating the matches.
- `get_task` takes a `task_id` as a decimal string. Use the issue's `order_number` from the search results.

To verify the connection, search for a known issue in the configured project and open its details. Classic issue numbers are specific to each project.
