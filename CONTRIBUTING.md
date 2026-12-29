# Contributing to Impulse

Start with the [build instructions](README.md#build-from-source) and the [source map](examples/IDE/README.md). Focus a change on a workflow that a developer can reproduce.

1. Open a branch and add a small example or failing test. Synthetic projects keep private code and credentials out of test fixtures.
2. Put portable IDE behavior in a Cradle module when its types fit. Use the browser host for rendering and native code for operating system access. Keep command names consistent across the browser, Mac and Windows. Test Windows file handling and the editor bridge using the [Windows guide](native/windows/README.md).
3. Rebuild the browser file after changing an embedded asset. Check keyboard access, light and dark colors and reduced motion for UI changes.
4. Describe the user-visible change and commands you ran in the pull request. Identify any checks you could not run on your platform.

## Focused checks

After `npm ci --ignore-scripts` and installing Chrome, run the relevant tests from the root. The shell script rebuilds the editor before running the listed suites.

```sh
bash tools/test.sh tests/ide-themes.mjs tests/ide-preferences.mjs
bash tools/test.sh tests/ide-connections.mjs tests/relay.mjs
bash tools/test.sh tests/ide-repository.mjs tests/ide-remotes.mjs
```

Mac Git tests require Xcode command line tools. Use temporary repositories for new Git tests. Keep remote operations local to the fixture. Add a stale-state case for any operation that applies a reviewed change. For performance changes, give the hardware, project size, warm-up, sample count, median and tail result. Compare the same workflow on the same machine.

## Boundaries

Only commit files needed to build, document or test the editor. Keep local projects, logs, tokens, Relay stores and generated apps out of patches. Leave the prebuilt compiler unchanged. See [NOTICE](NOTICE) for the separate licenses. Report sensitive findings through the [security process](SECURITY.md).
