## 2026-12-28, Every reference Insert the app receives gets an answer (#1487)

A tap on "Insert into notebook" on the iPhone once did nothing: no cell and
no "Couldn't insert". The cause of that run isn't proven. The app could be
silent in three ways:

- the notebook to insert into went away after Insert was enabled,
- the app had Insert off while the page's button was still on,
- the notebook's page, suspended or stuck, never answered the command.

The first two now tell the reference the insert was refused. For the third,
`commandWhenNotebookOpens` gives the page 15 seconds from when the command is
sent (the page itself waits up to 10 for the room), plus 2 seconds of grace.
The page gets the deadline as `window.ganymede.command`'s third argument, and
`insert-snippet` inserts nothing past it, so no cell appears after "Couldn't
insert". The 30 second wait for a notebook to open no longer ends a command
that was already sent.

The log (subsystem `com.ganymede-server.Ganymede`) now has, in category
`reference`, one line for each step with the click's request number: received,
no notebook takes it or Insert is off, sent to the notebook, then notebook
took it or notebook refused it or didn't answer. In category `page`, "page
gave no answer to insert-snippet in time" tells a hang from a refusal. No
"received" line after a tap means the message never reached the app.
