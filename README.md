# Table Listener

Lets chosen players type in the Foundry chat and have Claude Code act on it.

- `scripts/table-listener.mjs` (Foundry module, GM browser only): sends the chat lines of the chosen players to `ws://localhost:30312`.
- `listener/listen.mjs` (on the GM's PC): prints one line per message. The "Forge VTT" Claude session watches it, acts with the Familiar tools and answers in chat.

## Set up

1. Install the module with its manifest URL: `https://github.com/teshaman/table-listener/releases/latest/download/module.json`, then enable it in the world. On the GM's PC, copy `listener/config.example.json` to `listener/config.json` and put your own Foundry address in `origins`.
2. Configure Settings > Table Listener: tick **Enable**, fill **Players to listen to** with the user name(s), keep or change the **Trigger** (default `!`, empty = every line).
3. Start the "Forge VTT" launcher. The listener starts with the session.

The player then writes, for example, `!give me a torch` in the chat.

## Read aloud

Tick **Read typed lines aloud** and everyone at the table hears the chosen players' trigger lines. Every browser speaks for itself with its built-in voices, so there is no API key, no cost and almost no delay, and it works without the listener.

- **Voice** takes part of a voice name. List the voices of your browser with `game.modules.get("table-listener").api.voices()` in the console, try one with `...api.testVoice("Hello", "David")`.
- Voices differ per browser and computer. Microsoft Edge has the most natural ones.
- Each player sets their own volume; 0 turns it off for them.
- A browser stays silent until its page has been clicked once. Whispers are only spoken to those who can read them.

## Safety

- Only the active GM's browser connects; players never do.
- The listener accepts connections only from the addresses in `listener/config.json` (`origins`) and only on 127.0.0.1.
- The module never runs anything it receives.
