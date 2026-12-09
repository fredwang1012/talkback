"""The voice and face layer: read aloud (Boson TTS and its cache), lip-synced and live faces, the face and voice
libraries, the Realtime token and the answer clip.

It is meant to be reused without Talkback's books, so it imports only itself and shared plumbing: app.config,
app.users, app.ratelimit and app.usage. Book code imports this package, never the other way round
(tests/test_voiceface_boundary.py keeps it so).

Keep this file free of imports: app.schema imports voiceface.emotion for the emotion list, so anything imported here
would load with every reader of the book schema (the public API and the offline scripts included)."""
