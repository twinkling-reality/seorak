import { describe, expect, it } from "vitest";
import {
  SAFE_COMMAND_DESCRIPTOR_RE,
  sanitizeProcessCommand,
} from "../src/process-sanitizer.ts";

describe("process-sanitizer", () => {
  it("classifies Python unittest and pytest suites including macOS Framework Python.app", () => {
    expect(
      sanitizeProcessCommand(
        "Python",
        "/opt/homebrew/Cellar/python@3.12/Frameworks/Python.framework/Versions/3.12/Resources/Python.app/Contents/MacOS/Python -m unittest discover -s tests -p secret_test.py",
      ),
    ).toBe("python:unittest");

    expect(
      sanitizeProcessCommand(
        "python3.12",
        "PYTHONPATH=/secret/path API_TOKEN=sk-secret-999 python3.12 -m pytest tests/unit -k sensitive_prompt",
      ),
    ).toBe("python:pytest");

    expect(
      sanitizeProcessCommand(
        "python3",
        "python3 -c 'import os; print(\"SUPER_SECRET_INLINE_CODE\")'",
      ),
    ).toBe("python");

    expect(
      sanitizeProcessCommand("python3", "python3 /Users/dev/private-repo/train_model.py --key=abc"),
    ).toBe("python");
  });

  it("classifies Node/Bun test and build tools while discarding private script paths and prompts", () => {
    expect(
      sanitizeProcessCommand(
        "node",
        "/opt/homebrew/bin/node /Users/dev/repo/node_modules/.bin/vitest run packages/collector",
      ),
    ).toBe("vitest");

    expect(
      sanitizeProcessCommand(
        "node",
        "node /Users/dev/repo/node_modules/playwright/cli.js test --grep 'secret title'",
      ),
    ).toBe("playwright");

    expect(
      sanitizeProcessCommand(
        "node",
        "node /Users/dev/repo/scripts/custom-secret-script.mjs --token=secret123",
      ),
    ).toBe("node");
  });

  it("classifies macOS .app bundles, headless Chrome, and GPU helpers without leaking flags", () => {
    expect(
      sanitizeProcessCommand(
        "Google Chrome He",
        "/Applications/Google Chrome.app/Contents/Frameworks/Google Chrome Framework.framework/Helpers/Google Chrome Helper (Aperitif).app/Contents/MacOS/Google Chrome Helper (Aperitif) --type=gpu-process --field-trial-handle=999",
      ),
    ).toBe("chrome:gpu");

    expect(
      sanitizeProcessCommand(
        "Google Chrome",
        "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome --headless=new https://secret-internal.corp/token=xyz",
      ),
    ).toBe("chrome:headless");

    expect(
      sanitizeProcessCommand(
        "Antigravity Help",
        "/Applications/Antigravity.app/Contents/Frameworks/Antigravity Helper (GPU).app/Contents/MacOS/Antigravity Helper (GPU) --type=gpu-process",
      ),
    ).toBe("antigravity:gpu");

    expect(
      sanitizeProcessCommand(
        "Antigravity",
        "/Applications/Antigravity.app/Contents/MacOS/Antigravity",
      ),
    ).toBe("antigravity");
  });

  it("treats standalone binaries generically with zero prompt or argument leakage", () => {
    const claude = sanitizeProcessCommand(
      "claude",
      "/Users/dev/.local/bin/claude -p 'Write a migration for customer_ssn_table with secret_token_42'",
    );
    expect(claude).toBe("claude");
    expect(claude).not.toContain("customer_ssn");
    expect(claude).not.toContain("secret_token");

    // Generic binary basenames pass through naturally without special-casing.
    expect(sanitizeProcessCommand("ollama", "/opt/homebrew/bin/ollama serve")).toBe("ollama");
    expect(
      sanitizeProcessCommand("llama-server", "/usr/local/bin/llama-server -m /models/secret.gguf"),
    ).toBe("llama-server");
    expect(sanitizeProcessCommand("cargo", "cargo nextest run --workspace")).toBe("cargo:test");
    expect(sanitizeProcessCommand("go", "go test ./... -run TestSecret")).toBe("go:test");

    for (const sample of [claude, "ollama", "llama-server", "cargo:test", "go:test"]) {
      expect(sample).toMatch(SAFE_COMMAND_DESCRIPTOR_RE);
    }
  });

  it("names the kernel executable, never an argv fragment", () => {
    // An unquoted path with a space would tokenize argv[0] to "/Users/me/My".
    expect(
      sanitizeProcessCommand("tool", "/Users/me/My Secret Project/bin/tool --flag"),
    ).toBe("tool");
    // A `.app` path passed as an argument does not rename the process.
    expect(
      sanitizeProcessCommand(
        "codesign",
        "/usr/bin/codesign --verify /Applications/Private Thing.app/Contents/MacOS/Private Thing",
      ),
    ).toBe("codesign");
    // Claude Code's native host lives under a path with a space.
    expect(
      sanitizeProcessCommand(
        "claude",
        "/Users/me/Library/Application Support/Claude/claude-code/2.1.330/abc/claude.app/Contents/MacOS/claude --output-format stream-json",
      ),
    ).toBe("claude");
    // An Electron helper whose argv puts a script path before its flags.
    expect(
      sanitizeProcessCommand(
        "Cursor Helper (P",
        "/Applications/Cursor.app/Contents/Frameworks/Cursor Helper (Plugin).app/Contents/MacOS/Cursor Helper (Plugin) /Applications/Cursor.app/Contents/Resources/app/out/bootstrap-fork --type=extensionHost",
      ),
    ).toBe("cursor:helper");
    // Truncated kernel names are completed only by an argv[0] that extends them.
    expect(
      sanitizeProcessCommand("long-binary-name", "/opt/bin/long-binary-name-extra run"),
    ).toBe("long-binary-name-extra");
    expect(sanitizeProcessCommand("", "/opt/bin/anything --x")).toBe("other");
  });

  it("unwraps `uv run` only into a closed interpreter match", () => {
    expect(sanitizeProcessCommand("uv", "uv run --no-sync python -m pytest -q")).toBe(
      "python:pytest",
    );
    expect(sanitizeProcessCommand("uv", "uv run --no-sync deploy-acme-secret.py")).toBe("uv");
  });
});
