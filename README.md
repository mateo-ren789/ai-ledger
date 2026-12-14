# The AI Ledger

AI news, explained for everyone. A newspaper style site where each story has a plain English summary, a chart, a jargon buster and Google Gemini powered tools: "Explain it to me" (like I'm 12, for my boss, the skeptic's take) and "Ask the Ledger".

A password protected Newsroom lets the editor paste notes, draft a story with Gemini, edit it and publish. Posts are saved to `posts.json` in this repository through the GitHub API, so they survive server restarts.

Built by Mateo Anzola as Artifact 5 of the M.S. in Artificial Intelligence portfolio.

## Run
`npm start` (Node 18+, no dependencies)

## Environment variables
- `GEMINI_API_KEY`: Google Gemini API key
- `ADMIN_PASSWORD`: Newsroom password
- `GITHUB_TOKEN`: fine grained token with Contents read and write on this repo
- `GITHUB_REPO`: `mateo-ren789/ai-ledger`
- Optional: `GEMINI_MODEL`, `GEMINI_MODEL_FAST`, `DAILY_CAP`, `PER_IP_HOUR`
