# Truth or Bluff
Run: install Node.js 18+, then `npm install` and `npm start`, open http://localhost:3000 in two tabs.

Rules: the guesser has 30 seconds or the writer takes the point. A streak counts rounds won in a row (right guess or successful bluff). Ranks by total wins: Rookie 0, Detective 5, Trickster 15, Mastermind 30, Legend 60.

Ranks are saved in the player's browser (no accounts). Set a `SECRET` environment variable to a long random string on your host, or everyone's rank resets on restart. Players can still farm wins with two tabs or restore an older save, so don't attach prizes to ranks.

Put it online: push to GitHub and deploy as a Node web service (e.g. Render or Railway). It needs a host with WebSocket support; static hosting won't work.

Limits of this version: one server instance only; match scores, reports and matches are held in memory and reset on restart. Reports are by IP, and behind a host's proxy all players can share one IP, so set up real client IP handling (from the proxy's forwarded header) before going live, or bans can hit everyone. Contact filtering is basic. Add Terms, a Privacy Policy and moderation before a public launch.

## Deploy on Render (free tier works to start)
1. Put this folder in a GitHub repo.
2. On render.com choose New > Blueprint (or Web Service), pick the repo. `render.yaml` sets SECRET and TRUST_PROXY for you.
3. Open the URL it gives you in two phones or tabs to test. Free instances sleep when idle, so the first visit can take about a minute.
Edit `public/terms.html` and `public/privacy.html` (add a contact email) before sharing widely.
