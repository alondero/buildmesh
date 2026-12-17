# ADR 0075: Mesh Chat reads files only inside the authoring checkout and opens them only in the External editor

Status: accepted

## Context

Agents write screenshots, diagrams and reports into their checkouts and name
them in Mesh Chat. Chat showed a local image as a text placeholder, and a file
path was a button that handed the file to the operating system's default
handler (`open_in_editor`, which calls `ShellExecuteExW` on Windows). Message
text is not trusted: an agent can quote a web page or an issue body. A handler
lookup can run an allow-listed script extension such as `.ps1`, `.py` or
`.sh` instead of opening it for editing, and a path in a message could point
anywhere on disk.

The frontend already refused `~`, `..`, UNC and protocol-relative paths, but a
renderer check does not stop a symbolic link or junction inside the checkout
that points elsewhere, and the base path the renderer holds is only a hint.

## Decision

1. **The backend owns the boundary.** `read_chat_image`,
   `read_chat_file_preview` and `open_chat_file_in_editor` take the Mesh, the
   authoring node (or none for user and Companion messages) and the path as
   written. The checkout comes from the database: the node's
   `node_git_path` host path, or the Mesh path. A node from another Mesh is
   refused.
2. **Confinement happens twice.** The path is first resolved lexically, so a
   `..` escape is refused before the disk is touched and the answer does not
   reveal whether a file outside exists. The checkout and the target are then
   canonicalised, which resolves symbolic links and junctions, and the target
   must lie under the canonical checkout. WSL paths go through
   `env::to_host_path` like every other backend file operation.
3. **Images are allow-listed by content.** PNG, JPEG, GIF and WebP are
   recognised by their signature; SVG needs an `.svg` name and an `<svg` root.
   Images over 10 MiB, and anything else, are reported with a status and no
   bytes. The renderer turns the bytes into a `blob:` URL inside an `<img>`,
   where SVG scripts do not run.
4. **Text previews are bounded.** Files up to 1 MiB that are UTF-8 with no NUL
   in the first 8 KiB are returned for a read-only, line-numbered preview.
5. **Chat does not ask the operating system to open a file.** "Open in
   editor" starts the program in the `external_editor` preference, resolved
   on `PATH` (including `PATHEXT` on Windows), with the confined file as its
   only argument and no shell. With no editor set the command is refused with
   a message naming the setting. The setting is trusted user input: it is
   meant to name an editor, and the user guide says not to set a shell or
   interpreter there.
6. **Refusals are states, not errors.** Missing, outside, folder, too large and
   unsupported are values of `ChatFileStatus`, rendered inline in the message
   or the preview rather than as a toast per click.

## Consequences

- A user who never sets an External editor can still see images and preview
  files; only opening in an editor needs the setting.
- The general `open_in_editor` command keeps its default-handler behaviour for
  the Probe's file tree, which shows the user's own checkout rather than
  message text.
- A future Content Security Policy (issue #3216) must allow `img-src blob:` for
  local images. Remote images are unchanged by this decision and are the
  subject of that issue's loading policy.
- The Android client still opens a node's changed files for a path; it does
  not render local images.
