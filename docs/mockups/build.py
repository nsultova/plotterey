"""Build the clickable mockup: python3 docs/mockups/build.py [output.html]

The signature comes from personal/signature.svgfrag, which is never committed.
Without that file a neutral squiggle is used instead.
"""
import pathlib
import sys

here = pathlib.Path(__file__).resolve().parent
signature = here.parents[1] / "personal" / "signature.svgfrag"
placeholder = '<path vector-effect="non-scaling-stroke" d="M0 20C10-10 20-10 18 12S34 34 40 10S56-4 54 14S70 30 84 6"/>'
out = pathlib.Path(sys.argv[1]) if len(sys.argv) > 1 else here / "studio.html"
page = (here / "studio.template.html").read_text()
out.write_text(page.replace("__SIG__", signature.read_text() if signature.exists() else placeholder))
print(out)
