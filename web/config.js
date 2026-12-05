/* Site configuration. To turn on cloud accounts (sign in from any device),
 * create a Supabase project, run supabase/schema.sql in its SQL editor, then
 * paste the project URL and its public "anon" key here and run npm run build.
 * The anon key is meant to be public: the database rules in schema.sql decide
 * what each signed-in player may read and write. See docs/ACCOUNTS.md.
 * With these left empty, accounts are kept in each browser (device accounts). */
self.ArbiterConfig = {
  supabaseUrl: '',
  supabaseKey: ''
};
