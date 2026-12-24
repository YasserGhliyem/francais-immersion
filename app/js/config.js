// ⚙️ Configuration de l'app.
// - Laisse SUPABASE_URL / SUPABASE_ANON_KEY vides  => MODE LOCAL (données dans ce navigateur seulement).
// - Remplis-les (voir SETUP.md)                    => MODE CLOUD (sync PC + téléphone + Telegram).
// La clé publique ("publishable" sb_publishable_... ou "anon") est publique par design :
// la sécurité vient des règles RLS de Supabase.
// IMPORTANT : SUPABASE_URL doit être l'URL racine du projet (SANS /rest/v1/).
export const CONFIG = {
  SUPABASE_URL: "https://pubvjyhlpwxosxsutinq.supabase.co",
  SUPABASE_ANON_KEY: "sb_publishable_zKI6S7f4Y_G5wMTG-PW01A_netROJL-",

  USER_NAME: "Yasser",
  TIMEZONE: "Africa/Casablanca",
  DAY_RESET_HOUR: 3,       // la "journée" se termine à 03:00 du matin

  GOAL_MIN: 30,            // minimum validé
  LIGHT_GOAL_MIN: 10,      // objectif réduit (joker / mode imtihan)
  LIMIT_MIN: 45,           // hard limit
  GRACE_MIN: 5,            // grâce unique "+5 min bach n-sali l-vidéo"
  JOKERS_PER_MONTH: 3,

  SYNC_INTERVAL_SEC: 30,   // sauvegarde cloud toutes les 30 s
  EXAM_CHECKIN_DAYS: 3,    // check-in "wach mazal l-imtihanat ?" tous les 3 jours
  EXTERNAL_CONFIRM_GAP_MIN: 15, // au-delà, on demande confirmation (écoute externe, écran éteint)
};
