"""
WildcardCluster - A ComfyUI custom node that resolves multiple wildcard text files
into a single prompt template, supporting both random and sequential selection modes.

Each wildcard file gets a keyword (e.g., _hair, _gender, _clo) which is replaced
in the prompt template with a line drawn from the corresponding text file.

The frontend JavaScript (web/js/wildcard_cluster.js) provides a dynamic UI with
add/remove buttons for wildcard slots.  All slot configuration is serialised
into the *wildcards_config* JSON string widget that the backend reads.
"""

import os
import json
import random
import threading

# ---------------------------------------------------------------------------
# Path helpers
# ---------------------------------------------------------------------------

NODE_DIR = os.path.dirname(os.path.abspath(__file__))
WILDCARD_DIR = os.path.join(NODE_DIR, "wildcards")
STATE_FILE = os.path.join(WILDCARD_DIR, ".wildcard_state.json")

# ---------------------------------------------------------------------------
# Sequential-mode state (thread-safe)
# ---------------------------------------------------------------------------

_state_lock = threading.Lock()


def _load_state():
    """Load the sequential-index state from disk, or return an empty dict."""
    if not os.path.exists(STATE_FILE):
        return {}
    try:
        with open(STATE_FILE, "r", encoding="utf-8") as f:
            return json.load(f)
    except (json.JSONDecodeError, OSError):
        return {}


def _save_state(state):
    """Persist the sequential-index state to disk."""
    try:
        os.makedirs(WILDCARD_DIR, exist_ok=True)
        with open(STATE_FILE, "w", encoding="utf-8") as f:
            json.dump(state, f, indent=2)
    except OSError:
        pass  # best-effort; don't crash the node over state persistence


def _resolve_sequential(filepath, filename):
    """Pick the next line from *filepath*, cycling through the file round-robin."""
    with _state_lock:
        state = _load_state()
        lines = _read_lines(filepath)
        if not lines:
            return ""

        idx = state.get(filename, 0) % len(lines)
        chosen = lines[idx]
        state[filename] = (idx + 1) % len(lines)
        _save_state(state)
        return chosen


def _resolve_random(filepath, seed):
    """Pick a reproducible random line from *filepath* using *seed*."""
    lines = _read_lines(filepath)
    if not lines:
        return ""
    rng = random.Random(seed)
    return rng.choice(lines)


def _read_lines(filepath):
    """Read non-empty, non-comment lines from a wildcard text file."""
    if not os.path.isfile(filepath):
        return []
    try:
        with open(filepath, "r", encoding="utf-8") as f:
            return [
                stripped
                for line in f
                if (stripped := line.strip())
                and not stripped.startswith("#")
            ]
    except OSError:
        return []


def list_txt_files(base_dir: str) -> list[str]:
    """Return a sorted list of ``.txt`` files inside *base_dir*, recursively.

    Returns paths relative to *base_dir* so subdirectories appear as
    ``subfolder/file.txt``.  Returns an empty list on error.
    """
    try:
        base_path = os.path.normpath(base_dir)
        result: list[str] = []
        for dirpath, _dirnames, filenames in os.walk(base_path):
            for f in filenames:
                if f.lower().endswith(".txt"):
                    full = os.path.join(dirpath, f)
                    rel = os.path.relpath(full, base_path)
                    result.append(rel.replace("\\", "/"))  # normalise to / on Windows
        return sorted(result)
    except OSError:
        return []


def resolve_base_dir(base_dir: str = "") -> str:
    """Resolve the base directory that holds the wildcard text files.

    An empty value falls back to the node's own ``wildcards/`` folder.
    Relative paths are resolved against the node's directory so users
    can either type an absolute path or a folder next to the node.
    """
    base = (base_dir or "").strip()
    if not base:
        return WILDCARD_DIR
    if not os.path.isabs(base):
        base = os.path.join(NODE_DIR, base)
    return os.path.normpath(base)

# Default config is empty — the JS frontend will initialise one empty slot
_DEFAULT_CONFIG = ""


# ---------------------------------------------------------------------------
# Node
# ---------------------------------------------------------------------------

class WildcardCluster:
    """
    Combine multiple wildcard text files into a single prompt.

    Wildcard slots are managed dynamically by the frontend (add / remove
    buttons).  All slot definitions are stored as JSON in the
    *wildcards_config* widget and parsed at execution time.

    An optional *prompt_prefix* lets you chain text from upstream nodes.
    """

    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "prompt_template": (
                    "STRING",
                    {
                        "multiline": True,
                        "default": (
                            "A _gender person with _hair wearing _clo "
                            "sits on the beach"
                        ),
                        "placeholder": "Your prompt with _keywords...",
                    },
                ),
                "wildcards_config": (
                    "STRING",
                    {"default": _DEFAULT_CONFIG},
                ),
                "base_dir": (
                    "STRING",
                    {
                        "default": "",
                        "placeholder": f"default: {WILDCARD_DIR}",
                        "tooltip": (
                            "Folder containing the .txt wildcard files. "
                            "Leave empty to use the node's wildcards/ "
                            "folder."
                        ),
                    },
                ),
            },
            "optional": {
                "prompt_prefix": ("STRING", {"default": ""}),
                "seed": (
                    "INT",
                    {"default": 0, "min": 0, "max": 0xFFFFFFFF},
                ),
            },

        }

    RETURN_TYPES = ("STRING",)
    RETURN_NAMES = ("prompt",)
    FUNCTION = "process"
    CATEGORY = "wildcards"

    def process(
        self,
        prompt_template: str,
        wildcards_config: str = _DEFAULT_CONFIG,
        prompt_prefix: str = "",
        seed: int = 0,
        base_dir: str = "",
        **kwargs,
    ) -> tuple[str]:
        """
        Resolve all wildcard keywords in *prompt_template*.

        Parameters
        ----------
        prompt_template : str
            The template containing keywords to replace.
        wildcards_config : str
            JSON array of slot objects:
            [{"keyword": "_hair", "file": "hair.txt", "mode": "random"}, …]
        prompt_prefix : str
            Optional text prepended to the final output.
        seed : int
            Seed for reproducible random selection.
        base_dir : str
            Folder containing the wildcard files. Empty = node default.
        """
        # Parse the slot configuration ---------------------------------------
        try:
            slots = json.loads(wildcards_config)
        except (json.JSONDecodeError, TypeError):
            slots = []

        if not isinstance(slots, list):
            slots = []

        # Resolve the base directory for wildcard files ----------------------
        base = resolve_base_dir(base_dir)

        # Collect replacements -----------------------------------------------
        replacements: list[tuple[str, str]] = []  # (keyword, replacement)

        for i, slot in enumerate(slots):
            keyword: str = (slot.get("keyword") or "").strip()
            filename: str = slot.get("file", "none")
            mode: str = slot.get("mode", "random")

            if not keyword or filename == "none":
                continue

            filepath = os.path.normpath(os.path.join(base, filename))
            # Guard against path traversal outside the base directory.
            if not filepath.startswith(base + os.sep):
                continue

            if mode == "sequential":
                replacement = _resolve_sequential(filepath, filename)
            else:
                # Deterministic per-slot seed: base seed + slot position
                slot_seed = seed + i
                replacement = _resolve_random(filepath, slot_seed)

            if not replacement:
                continue

            replacements.append((keyword, replacement))

        # Sort by keyword length descending so shorter keywords don't
        # corrupt longer ones that share a prefix (e.g. _hair vs _hair_color).
        replacements.sort(key=lambda kv: len(kv[0]), reverse=True)

        # Apply replacements -------------------------------------------------
        result = prompt_template
        for keyword, replacement in replacements:
            result = result.replace(keyword, replacement)

        # Prepend optional chained prefix ------------------------------------
        prefix = (prompt_prefix or "").strip()
        if prefix:
            result = f"{prefix} {result}".strip()

        return (result,)


# ---------------------------------------------------------------------------
# ComfyUI registration
# ---------------------------------------------------------------------------

NODE_CLASS_MAPPINGS = {
    "WildcardCluster": WildcardCluster,
}

NODE_DISPLAY_NAME_MAPPINGS = {
    "WildcardCluster": "Wildcard Cluster",
}
