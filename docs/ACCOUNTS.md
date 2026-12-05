# Accounts

Arbiter asks players to sign in, so each player's rating, games, bot choice
and unfinished game are kept in their own account. Settings (board theme,
sounds and so on) and the engine lab stay with the browser.

There are two kinds of account. The site uses **device accounts** until it is
given a Supabase project, and **cloud accounts** after that.

| | Device accounts | Cloud accounts |
|---|---|---|
| Setup | none | a free Supabase project (below) |
| Sign in with | username and password | email and password |
| Where data lives | this browser only | Supabase, with a copy in each browser |
| Sign in on another device | no | yes, and the rating and games follow |
| Admin flag for the site owner | no | yes (`is_admin`) |

Anyone can also **play as a guest**. A guest's games and rating are kept in
memory and are gone when the page is closed.

The first account made in a browser can take over the rating and games that
were saved there before accounts existed. The sign-up form offers this with a
checkbox.

## Device accounts

Accounts are stored in the browser's `localStorage`. Passwords are never
stored. Each account keeps a random salt and a PBKDF2-SHA-256 hash (150,000
iterations) made with the browser's Web Crypto API. Signing in with a password
stops someone else using your account in the same browser. It does not encrypt
the games: anyone with access to the browser's stored data can read them.
Clearing the site's data deletes the accounts.

## Turning on cloud accounts

This takes about ten minutes, in a browser. Supabase's free plan is enough.

1. Go to [supabase.com](https://supabase.com), sign up (signing in with GitHub
   works), and choose **New project**. Give it a name such as `arbiter`, set a
   database password (keep it somewhere safe; Arbiter does not need it) and
   pick the region nearest to you.
2. When the project is ready, open **SQL Editor**, choose **New query**, paste
   the whole of [`supabase/schema.sql`](../supabase/schema.sql) and press
   **Run**. It should report success. It creates the `profiles` table, its
   access rules, the sign-up trigger and the username check.
3. Open **Authentication → URL Configuration** and set **Site URL** to the
   address of the site, for example `https://luckytudy1.github.io/arbiter/`.
   Confirmation emails link back there.
4. Under **Authentication → Sign In / Providers → Email**, choose whether new
   players must confirm their email:
   - **Confirm email on** (the default): new players get an email with a link
     and sign in after clicking it. Supabase's built-in email sender is limited
     to a few emails an hour, which suits a small site. Add your own SMTP
     server under **Authentication → Emails** for more.
   - **Confirm email off**: players can sign in as soon as they sign up.
5. Open **Project Settings → API Keys** (on some projects, **Settings → API**)
   and copy the **Project URL** and the **publishable** key (older projects
   call it the `anon` `public` key). Both are meant to be public. The access
   rules from step 2 decide what each player can read and write. Never copy
   the `secret` or `service_role` key into the site.
6. Put them in [`web/config.js`](../web/config.js):

   ```js
   self.ArbiterConfig = {
     supabaseUrl: 'https://abcdefghijklmnop.supabase.co',
     supabaseKey: 'sb_publishable_...'
   };
   ```

   Then rebuild the page and publish it:

   ```bash
   npm run build
   ```

   ```bash
   npm test
   ```

   Commit and push to `main`. GitHub Pages serves the new page within a
   minute or two.

From then on the sign-in screen asks for an email address. Device accounts
made earlier stay in their browsers but are no longer offered.

### Making yourself an admin

Sign up on the site, then run this in the Supabase SQL editor with your own
username:

```sql
update public.profiles set is_admin = true where lower(username) = lower('YourName');
```

Players cannot change this flag themselves. The app reads it at sign-in
(`accounts.user().admin`) so that owner-only features can check it.

## What is stored

Each cloud account has one row in `public.profiles`:

| Column | Contents |
|---|---|
| `id` | the Supabase Auth user id |
| `username` | chosen at sign-up; 3–20 letters, numbers, `-` or `_`; unique, ignoring case |
| `data` | JSON: the rating profile and the 40 most recent games (moves, result and review summary; full reviews are re-run when a game is opened) |
| `is_admin` | `false` unless set by the owner as above |
| `created_at`, `updated_at` | timestamps |

Row-level security lets a signed-in player read and update only their own row,
and only its `data` and `updated_at` columns. Rows are created by a trigger
when someone signs up, and deleted with the user. Anonymous visitors can only
ask whether a username is free.

Syncing happens when a player signs in, about a second and a half after each
game or rating change, and on sign-out. Each time, the app fetches the
server's copy, merges it with the browser's and writes the result back. The
rating profile with more rated games wins, and games from both copies are
kept, so a device with older data cannot overwrite newer games. If two devices
each finish a rated game without syncing in between, only one of those two
rating changes is kept; both games stay in the list.

## Development

- `web/accounts.js` holds both back ends behind one interface. It has no DOM
  access, so `test/accounts.js` runs it in Node with fake storage and a fake
  Supabase server.
- `test/sql/` checks `supabase/schema.sql` on a plain PostgreSQL 15 or later.
  It runs the schema twice, then tests the access rules as the `anon` and
  `authenticated` roles:

  ```bash
  createdb arbiter_schema_test
  ```

  ```bash
  psql -d arbiter_schema_test -v ON_ERROR_STOP=1 -f test/sql/supabase-stub.sql -f supabase/schema.sql -f supabase/schema.sql -f test/sql/schema-checks.sql
  ```

  The last line of output is `all schema checks passed`.
