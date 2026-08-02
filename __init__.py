"""
WildcardCluster - A ComfyUI custom node for multi-wildcard prompt resolution.

Load multiple wildcard text files, assign each a keyword, and resolve them
all in a single prompt template — with optional prompt chaining support.

The frontend JavaScript (web/js/) provides a dynamic table UI with add /
remove buttons for managing wildcard slots, and a "Load" file chooser that
lists the .txt files under the node's base directory.
"""

from .wildcard_cluster import (
    NODE_CLASS_MAPPINGS,
    NODE_DISPLAY_NAME_MAPPINGS,
    WILDCARD_DIR,
    list_txt_files,
    resolve_base_dir,
)

WEB_DIRECTORY = "./web/js"

# ---------------------------------------------------------------------------
# Server API — lists the .txt files available in a base directory.
# The frontend "Load" chooser (rgthree-style) calls this endpoint so the
# file list always reflects the node's current base_dir setting.
# ---------------------------------------------------------------------------
try:
    from aiohttp import web
    from server import PromptServer

    # Note: ComfyUI's frontend api.fetchApi() prepends "/api" to routes that
    # don't already start with it, so the route must be registered here.
    @PromptServer.instance.routes.get("/api/wildcard_cluster/files")
    async def wildcard_cluster_list_files(request):
        """Return the .txt files available under the requested base dir."""
        base_dir = request.query.get("base_dir", "")
        base = resolve_base_dir(base_dir)
        return web.json_response(
            {"files": list_txt_files(base), "base_dir": base}
        )

except ImportError:
    # Not running inside ComfyUI (e.g. standalone import for tests).
    pass

__all__ = [
    "NODE_CLASS_MAPPINGS",
    "NODE_DISPLAY_NAME_MAPPINGS",
    "WEB_DIRECTORY",
]
