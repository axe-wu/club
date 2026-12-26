import {
  markdownLineEndingOrSpace,
  unicodePunctuation,
  unicodeWhitespace,
} from "micromark-util-character";
import type { Code, Construct, Extension, State } from "micromark-util-types";
import type { Processor } from "unified";

const ASTERISK = 42;

function isWordBoundary(code: Code): boolean {
  return code === null || markdownLineEndingOrSpace(code) || unicodeWhitespace(code);
}

function isPunctuation(code: Code): boolean {
  return !isWordBoundary(code) && unicodePunctuation(code);
}

// CJK ideographs, kana, hangul, bopomofo, and fullwidth alphanumerics.
function isCjkOrFullwidthWord(code: Code): boolean {
  if (code === null || code < 0x1100) return false;
  return (
    (code >= 0x1100 && code <= 0x11ff) ||
    (code >= 0x2e80 && code <= 0x2fdf) ||
    (code >= 0x3040 && code <= 0x30ff) ||
    (code >= 0x3100 && code <= 0x31ff) ||
    (code >= 0x3400 && code <= 0x4dbf) ||
    (code >= 0x4e00 && code <= 0x9fff) ||
    (code >= 0xa960 && code <= 0xa97f) ||
    (code >= 0xac00 && code <= 0xd7ff) ||
    (code >= 0xf900 && code <= 0xfaff) ||
    (code >= 0xff10 && code <= 0xff19) ||
    (code >= 0xff21 && code <= 0xff3a) ||
    (code >= 0xff41 && code <= 0xff5a) ||
    (code >= 0xff66 && code <= 0xffdc) ||
    (code >= 0x20000 && code <= 0x323af)
  );
}

// Exclusive CJK and fullwidth punctuation (excludes universal Western marks like “ ” — …).
function isExclusiveCjkPunctuation(code: Code): boolean {
  if (code === null || code < 0x3001) return false;
  return (
    (code >= 0x3001 && code <= 0x303f) ||
    (code >= 0xfe10 && code <= 0xfe1f) ||
    (code >= 0xfe30 && code <= 0xfe6b) ||
    (code >= 0xff01 && code <= 0xff0f) ||
    (code >= 0xff1a && code <= 0xff20) ||
    (code >= 0xff3b && code <= 0xff40) ||
    (code >= 0xff5b && code <= 0xff65)
  );
}

// Wraps built-in CommonMark `*` attention without replacing its resolver or touching `_`.
const cjkAsteriskConstruct: Construct = {
  name: "cjkAttention",
  tokenize(effects, ok, nok) {
    const candidates = this.parser.constructs.text[ASTERISK];
    const coreAttention = Array.isArray(candidates)
      ? candidates.find((candidate) => candidate.name === "attention")
      : candidates?.name === "attention"
        ? candidates
        : undefined;
    if (!coreAttention) return nok;

    const previous = this.previous;
    const afterCoreAttention: State = (code) => {
      const last = this.events.at(-1);
      if (last?.[0] === "exit" && last[1].type === "attentionSequence") {
        const token = last[1];
        // CommonMark blocks `*` flanked by punctuation on one side and a non-whitespace word
        // char on the other. Relax only `*` when CJK words or exclusive CJK punctuation border it.
        if (
          !token._open &&
          isPunctuation(code) &&
          (isCjkOrFullwidthWord(previous) || isExclusiveCjkPunctuation(code))
        ) {
          token._open = true;
        }
        if (
          !token._close &&
          isPunctuation(previous) &&
          (isCjkOrFullwidthWord(code) || isExclusiveCjkPunctuation(previous))
        ) {
          token._close = true;
        }
      }
      return ok(code);
    };

    return effects.attempt(coreAttention, afterCoreAttention, nok);
  },
};

const CJK_ATTENTION_EXTENSION: Extension = {
  text: {
    [ASTERISK]: cjkAsteriskConstruct,
  },
};

/**
 * Enables CJK-friendly `*` emphasis flanking so bold/italic spans bordered by CJK punctuation
 * or inline code adjacent to CJK characters render instead of falling back to literal asterisks.
 */
function attachCjkEmphasis(this: Processor): undefined {
  const data = this.data();
  const micromarkExtensions = data.micromarkExtensions ?? (data.micromarkExtensions = []);
  micromarkExtensions.push(CJK_ATTENTION_EXTENSION);
}

export const remarkCjkEmphasis = attachCjkEmphasis;
