# Contributing

Thanks for looking. Bug reports, review comments and small pull requests are welcome.

```bash
npm install
npm run dev     # restarts on changes to server/, public/ and brand.json
npm test        # unit tests, no browser needed
```

The end-to-end test drives real browsers and needs Playwright (see the README, Development section). Please run it when you change `public/js/mesh.js`, `crypto.js` or the signalling server.

Guidelines:

- Keep it dependency-free in the browser and with `ws` as the only server dependency, unless there is a strong reason.
- Anything that changes what the server can see, or how keys are made or delivered, should update [SECURITY.md](SECURITY.md) and [docs/KEYS.md](docs/KEYS.md) in the same pull request.
- Keep user-facing text in `public/js/strings.js` so deployments can override it.
- Small, focused pull requests with a clear description.

Security problems: please follow [SECURITY.md](SECURITY.md) and do not open a public issue.
