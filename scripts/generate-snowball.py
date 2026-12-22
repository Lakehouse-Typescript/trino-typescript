"""Generate the Snowball JavaScript used by word_stem.

Usage: python3 scripts/generate-snowball.py /path/to/snowball-2.2.0
Build the Snowball compiler in that directory first with `make snowball`.
"""
import re
import subprocess
import sys
import tempfile
from pathlib import Path


source = Path(sys.argv[1]).resolve()
compiler = source / "snowball"
version = subprocess.check_output([compiler, "--version"], text=True).strip()
if version != "Snowball compiler version 2.2.0":
    raise ValueError(f"Expected Snowball 2.2.0, received {version}")

languages = {
    "ca": "catalan", "da": "danish", "de": "german", "en": "english",
    "es": "spanish", "eu": "basque", "fi": "finnish", "fr": "french",
    "hu": "hungarian", "hy": "armenian", "ir": "irish", "it": "italian",
    "lt": "lithuanian", "nl": "dutch", "no": "norwegian", "pt": "portuguese",
    "ro": "romanian", "ru": "russian", "sv": "swedish", "tr": "turkish",
}

runtime = (source / "javascript/base-stemmer.js").read_text()
runtime = runtime.replace("BaseStemmer = function", "const BaseStemmer = function", 1)
parts = ["// Generated from Snowball 2.2.0. See scripts/generate-snowball.py and NOTICE.\n", runtime]
constructors = []
with tempfile.TemporaryDirectory() as temporary:
    for code, language in languages.items():
        output = Path(temporary) / f"{language}-stemmer"
        subprocess.run([compiler, source / f"algorithms/{language}.sbl", "-js", "-o", output], check=True)
        generated = output.with_suffix(".js").read_text()
        constructor = language.capitalize() + "Stemmer"
        generated, count = re.subn(rf"^{constructor} = function", f"const {constructor} = function", generated, count=1, flags=re.M)
        if count != 1:
            raise ValueError(f"Missing constructor for {language}")
        generated = generated.replace("this.stem();\n        return base.getCurrent();", "return this.stem() ? base.getCurrent() : word;")
        parts.append(generated)
        constructors.append(f"  {code}: {constructor},")

parts.append("const constructors = {\n" + "\n".join(constructors) + "\n};\n")
parts.append("""const instances = new Map();

/**
 * @param {string} language
 * @param {string} word
 * @returns {string | undefined}
 */
export function stemWord(language, word) {
    if (!Object.hasOwn(constructors, language)) return undefined;
    let stemmer = instances.get(language);
    if (stemmer === undefined) {
        stemmer = new constructors[language]();
        instances.set(language, stemmer);
    }
    return stemmer.stemWord(word);
}
""")
destination = Path(__file__).resolve().parents[1] / "src/vendor/snowball.js"
destination.parent.mkdir(parents=True, exist_ok=True)
destination.write_text("\n".join(parts))
