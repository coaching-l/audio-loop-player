// Public translation Worker URL. Never put an API key in browser assets.
export const CONTEXT_TRANSLATION_URL = "https://coaching-l-translation.hitch1126.workers.dev/v2/translate";
// The service the admin chose: the same as the Worker's TRANSLATION_ENGINE (deepl, openai or
// anthropic). Users approve it before anything is sent; the Worker refuses any other one.
export const CONTEXT_TRANSLATION_ENGINE = "deepl";
