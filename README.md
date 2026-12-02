# Knit Assistant

A phone app for knitting, hosted at https://ef-erraticpatterns.github.io/Knit-Assistant/. Add it to the home screen from Safari's Share menu.

- **Wishlist**: patterns you'd like to knit, with a link, photo and notes. "Start as project" turns one into a project.
- **Projects**: each project's photo, status, size, yarn, shopping list and notes, plus a stash of yarn you own.
- **Knitting**: a big row counter, extra counters for repeats, and, once a pattern is added, every part written out step by step with stitch-count checks and the original pattern one tap away. Count hands-free by voice ("next" / "weiter") or with a Bluetooth page turner. The screen stays on while it's open.
- **Glossary**: knitting abbreviations and terms.
- **Ask**: an AI knitting expert that knows which project and part you're on.

Pattern reading and Ask use OpenRouter with your own key (Settings). Patterns can be a PDF (scanned PDFs too), photos of the pages, or pasted text.

Everything is stored on the device. To keep an iPhone and iPad in step, turn on sync in Settings: it saves to a private GitHub repository you own, using a token limited to that repository. Settings → Backup exports or restores a backup file, including exports from the first version of the app.

No build step: plain HTML, CSS and JavaScript modules in `js/`.
