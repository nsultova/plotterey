"""Build the clickable mockup: python3 docs/mockups/build.py [output.html]

The signature comes from personal/signature.svgfrag, which is never committed.
Without that file the app simply has no signature.
"""
import pathlib
import sys

here = pathlib.Path(__file__).resolve().parent
signature = here.parents[1] / "personal" / "signature.svgfrag"
out = pathlib.Path(sys.argv[1]) if len(sys.argv) > 1 else here / "studio.html"
page = (here / "studio.template.html").read_text()
out.write_text(page.replace("__SIG__", signature.read_text() if signature.exists() else ""))
print(out)
