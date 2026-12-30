# Sloth My Pi

Ask a local model about the code in your VS Code workspace. Sloth My Pi uses [Oh My Pi](https://github.com/can1357/oh-my-pi) to manage the conversation and [Unsloth Studio](https://unsloth.ai/docs/integrations/unsloth-start) to run the model.

The sidebar streams replies, shows expandable tool results and lets you answer questions inline. The assistant can read and search your project. It cannot edit files or run commands, and tool calls leave the integrated terminal closed.

## Install

You need VS Code desktop 1.100 or later, the Oh My Pi executable (`omp`) and Unsloth Studio. Install OMP and Studio separately. Use a trusted local folder. Remote SSH, WSL and Dev Containers are unsupported.

If you already have `sloth-my-pi.vsix`, skip the build. To build from GitHub, install Git and Node.js 22.23 or newer with npm, then run these commands.

```sh
git clone https://github.com/dbr025/sloth-my-pi.git
cd sloth-my-pi
npm ci
npm run package
```

In VS Code, open **Extensions → … → Install from VSIX** and select `sloth-my-pi.vsix` in the repository root. The installer is generated locally and excluded from Git.

## Connect to Unsloth

1. Load a model that supports tool calling in Unsloth Studio. Keep Studio running. The initial live test used Qwen4 35B A3B with the `UD-IQ4_XS` GGUF and a 32,768-token context.
2. Open your project folder in VS Code. Select the **π speech bubble** in the activity bar or run **Sloth My Pi: Open Chat** from the Command Palette.
3. If prompted, create or copy a key in **Unsloth Settings → API**. Click **Set API key** in the sidebar and paste it into the masked VS Code prompt.
4. Click **Refresh** if the model was still loading. Check the model name in the composer.

Try this on a repository with a README.

> Read the README and list the main source folders. Ask me an interactive question about which part to explore, then walk me through the relevant files.

## Using the sidebar

| Action | Control |
| --- | --- |
| Send, insert a newline or stop | **Enter**, **Shift+Enter** or **Escape** |
| Attach a selection, file or folder listing | Use **+** beside the message box, or right-click in the editor or Explorer and choose **Add to Sloth My Pi** |
| Open the attachment picker from an editor | **⌘⌥L** on macOS or **Ctrl+Alt+L** elsewhere |
| Start a new chat or reopen an earlier one | Use **+** or the history clock in the sidebar title bar |
| Choose a loaded model | Click its name in the composer. Load or unload models in Studio |
| Adjust Qwen4 reasoning | Click the effort beside the model name. The default is **Low** |
| Inspect a tool result or reasoning | Expand the corresponding row in the conversation |
| Answer an interactive question | Select an option, type your own answer or dismiss the question |

The last active chat reopens automatically. The context meter updates after each turn. To keep Explorer visible, drag the Sloth My Pi view to the secondary sidebar.

## Settings and troubleshooting

Open the sidebar gear to edit the two application settings.

| Setting | Default | Purpose |
| --- | --- | --- |
| `slothMyPi.server` | `http://127.0.0.1:8888/v1` | Local Studio API URL. Only loopback addresses are accepted |
| `slothMyPi.ompPath` | Empty | Absolute path to the executable. When empty, the extension tries `~/.local/bin/omp`, then `omp` on PATH |

- **Cannot reach Unsloth** — Check that Studio is running and the port matches the server setting. Run **Sloth My Pi: Refresh Models**.
- **Invalid API key** — Run **Sloth My Pi: Set Studio API Key** for the current server URL. To remove it, run **Sloth My Pi: Forget Studio API Key**.
- **Cannot start Oh My Pi** — Run `omp --version` in a shell. If VS Code cannot find the executable, enter its absolute path in settings. The tested release was OMP 19.9.0.
- **Previous model unloaded** — Reload that model in Studio and refresh, or click the model name and choose another loaded model.
- **Search stopped early** — Ask the model to search a specific subfolder. Large searches and file reads have limits to keep prompts small.

## Project access and storage

The extension starts an isolated OMP profile in the background over `rpc-ui`. It disables OMP’s built-in tools, project-supplied configuration and automatic chat titles. It registers four tools through the extension.

| Tool | Behaviour |
| --- | --- |
| `list_files` | List up to 150 files beneath a project folder. Folder attachments use this listing |
| `read_file` | Read a page of up to 200 lines or about 12,000 characters from a text file up to 512 KiB. Later pages can be requested |
| `search_files` | Search for literal text across up to 400 files or roughly 16 MiB and return up to 40 matching lines |
| `ask_user` | Ask one question with optional suggested answers and a free-text field |

Full-file attachments use the first page of a file. An explicit editor selection can exceed the page or file size limit. All attachments together can contain up to 36,000 characters per message.

In a multi-root workspace, only the first folder is used. Reads can include unsaved edits to existing files. The extension excludes common generated and sensitive paths such as `.git`, `node_modules`, `.env` and private key files. It does not interpret every ignore rule or detect secrets embedded in source code.

VS Code SecretStorage holds the API key for each server URL. When no key is saved, the extension checks `UNSLOTH_API_KEY` in the VS Code process environment. Workspace storage holds the OMP profile and chat history, which can include source text, reasoning and tool output. OMP’s offline flag limits auxiliary providers. It does not enforce operating-system network isolation.

## Development

Run these from the repository root after `npm ci`.

| Command | What it checks or builds |
| --- | --- |
| `npm test` | TypeScript, bundled code, project access, protocol frames and transcript handling |
| `npm run test:browser` | Sidebar and interactive questions in Chrome. Set `CHROME_PATH` if Chrome is outside the default macOS location |
| `npm run test:omp` | The installed OMP binary against a temporary local test server, including tool calls, cancellation and session restoration. Set `SLOTH_MY_PI_TEST_OMP` to override the executable path |
| `npm run build` | Extension and sidebar bundles in `dist/` |
| `npm run package` | Installable `sloth-my-pi.vsix` |

The automated tests use synthetic data and require no model download. The initial live test used macOS, VS Code 1.151.1, OMP 19.9.0 and Unsloth 2026.12.18.

The [extension host](src/extension.ts) owns the VS Code commands and sessions. The [OMP adapter](src/rpc.ts) and [Studio client](src/studio.ts) handle communication. The [project tools](src/project.ts) enforce read limits. The [sidebar](src/view.ts) and [question controls](src/questions.ts) render the conversation.
