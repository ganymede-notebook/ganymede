## 2026-12-29, Readable release notes (#1500)

A release's notes were the merged pull request titles, written for
developers. `release-notes.yml`, started by hand for a tag, now writes notes
for users with an open-weight model on OpenRouter
(`scripts/release-notes.mjs`; [Releasing](../releasing.md#written-release-notes)).

- **One request, no agent.** The script can fetch everything the notes are
  made from before the model is called: a release's pull requests are
  listed in its body. An agent would add requests, tools and a way for text
  in a description to steer them, for nothing it needs to look up.
- **"What changes", not titles alone.** Notes written from titles gave
  wrong facts: a title is short, and a model fills in what it leaves out.
  The template's "What changes" section says what the change does.
- **Two jobs.** The job with the model's key can only read the repository.
  The job that edits the release has no key and runs the blocking checks
  again, so the key and the write access are never in the same job, and the
  model's answer reaches the release only through those checks.
- **Publish what was read.** The model's answer differs from run to run, so
  a publishing run takes the notes of a preview by its run ID instead of
  asking again.

The model's answer is checked before anything is published: pull request
numbers against the source's own headings (a description's line that looks
like one is escaped), and no links, mentions, HTML or tables outside code.
The checks don't parse all of Markdown. What they can't read for sure is
blocked: a code span that doesn't close on its line, a code block opened on
a list or quote line, a fence that may or may not close a list item's
block.

The request uses `node:https`, not `fetch`, which gives up on a response
after five minutes; the timeout here is ten.
