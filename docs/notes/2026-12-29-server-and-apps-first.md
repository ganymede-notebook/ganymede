## 2026-12-29, landing page and README in the project's own order (#1505)

Since #689 the landing page and README had notebooks as programs right
after the apps, and the landing page's introduction gave it a sentence of
its own. That order came from the priority list of the time, and it
overstated the feature: it came late, after the server, the apps, the
TypeScript libraries and connected machines.

Both now open with the lightweight, portable server and the iPhone, iPad
and Mac apps, then the TypeScript libraries, notebooks shared with an
agent, and other machines. Notebooks as programs is one paragraph near
the end of the landing page, and its example moved out: the guide has
the same one worked through. In the docs overview and the sidebar it now
comes after the apps, agents and Jupyter tools. No guide page changed.

The landing page's introduction starts with the server, but its sections
still start with the apps, since they are the main way to use Ganymede.
The server's own section comes later, with the command-line install.

The TypeScript section now names what cdp-kernel, `device` and `probe`
add, and connected machines have a section. Before, the page had only a
passing mention of either.
