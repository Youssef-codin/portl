# portl

One login shared by NexusPay and Blndr, and one front door for every request.
The design is in [docs/system-guide.html](docs/system-guide.html).

## Develop

```sh
bun install
cp .env.example .env
docker compose up -d redis postgres
bun lint && bun typecheck && bun run test
```
