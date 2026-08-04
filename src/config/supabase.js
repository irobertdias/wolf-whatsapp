module.exports = function carregar_supabase(ctx) {
const { createClient } = require("@supabase/supabase-js");
const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY);

  Object.assign(ctx, {
    createClient,
    supabase
  });
  return ctx;
};
