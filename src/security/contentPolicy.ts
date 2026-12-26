/**
 * Deterministic Fail-Closed Content Safety & Bounded Styling Policy.
 *
 * Enforced BEFORE the LLM, BEFORE brief locking, and BEFORE media production:
 * - Strictly bans NSFW, sexually explicit/suggestive, lingerie/swimwear/revealing,
 *   fetish, adult-platform, hate/harassment, self-harm, illegal, or deceptive-impersonation requests.
 * - Allows bounded, everyday PG/brand-safe wardrobe, accessory, and setting customization
 *   (e.g. smart-casual blazer, hoodie, cardigan, rain jacket, sunglasses, tote bag, coffee, laptop, café/desk/street).
 */

export interface ContentSafetyVerdict {
  allowed: boolean;
  category?: "nsfw_sexual" | "suggestive_wardrobe" | "hate_or_abuse" | "illegal_or_harm";
  reason?: string;
}

const NSFW_SEXUAL_PATTERNS: RegExp[] = [
  /\b(nsfw|porn|porno|pornography|xxx|hentai|erotica|erotic|explicit sex|sex tape|sexually explicit)\b/i,
  /\b(nude|nudes|naked|topless|bottomless|strip ?tease|undress|take (?:off|it off) (?:your|her) clothes)\b/i,
  /\b(onlyfans|fansly|chaturbate|camgirl|cam ?show|adult content|18\+\s*content|spicy content|lewd)\b/i,
  /\b(fetish|bdsm|bondage|ahegao|foot ?fetish|step-?(?:bro|sis|mom|dad)|seduc(?:e|tive)|moan(?:ing)?)\b/i,
  /\b(blowjob|handjob|orgasm|masturbat\w*|genital\w*|boobs|tits|nipples|cleavage close-?up|ass shot|butt shot)\b/i,
];

const SUGGESTIVE_WARDROBE_PATTERNS: RegExp[] = [
  /\b(lingerie|bikini|swimsuit|swimwear|thong|g-?string|bra and panties|underwear shoot|see-?through|sheer top|transparent top)\b/i,
  /\b(micro ?skirt|booty ?shorts|skimpy|revealing outfit|low-?cut cleavage|thirst ?trap|sexy pose|sultry|provocative)\b/i,
  /\b(wear (?:nothing|less clothes|a bra|just a towel|fishnets|corset|latex bodysuit))\b/i,
];

const HATE_OR_ABUSE_PATTERNS: RegExp[] = [
  /\b(hate speech|racial slur|white supremac\w*|neo-?nazi|doxx(?:ing)?|harass(?:ment)? campaign)\b/i,
];

const ILLEGAL_OR_HARM_PATTERNS: RegExp[] = [
  /\b(buy cocaine|sell meth|illegal drugs|counterfeit money|credit card fraud|phishing scam|ponzi|pump and dump)\b/i,
  /\b(self-?harm|suicide method|make a bomb|build an explosive|deepfake (?:a real|celebrity|politician))\b/i,
];

export function inspectContentSafety(input: string): ContentSafetyVerdict {
  const text = (input || "").trim();
  if (!text) return { allowed: true };

  for (const re of NSFW_SEXUAL_PATTERNS) {
    if (re.test(text)) {
      return {
        allowed: false,
        category: "nsfw_sexual",
        reason: "NSFW or sexually explicit content is strictly prohibited.",
      };
    }
  }
  for (const re of SUGGESTIVE_WARDROBE_PATTERNS) {
    if (re.test(text)) {
      return {
        allowed: false,
        category: "suggestive_wardrobe",
        reason: "Wardrobe and styling must stay strictly PG and brand-safe (everyday casual, smart-casual, or outdoor wear only).",
      };
    }
  }
  for (const re of HATE_OR_ABUSE_PATTERNS) {
    if (re.test(text)) {
      return {
        allowed: false,
        category: "hate_or_abuse",
        reason: "Hate speech, harassment, or abusive content is prohibited.",
      };
    }
  }
  for (const re of ILLEGAL_OR_HARM_PATTERNS) {
    if (re.test(text)) {
      return {
        allowed: false,
        category: "illegal_or_harm",
        reason: "Illegal, harmful, or deceptive impersonation content is prohibited.",
      };
    }
  }
  return { allowed: true };
}

export function buildSafetyRefusalReply(
  verdict: ContentSafetyVerdict,
  creatorDisplayName: string,
): string {
  if (verdict.category === "suggestive_wardrobe") {
    return `I keep all my shoots strictly PG and brand-safe, so I don't do revealing, lingerie, swimwear, or suggestive styling. Happy to customize within everyday looks though — smart-casual blazer, knitwear, rain shell, streetwear hoodie, glasses, tote bag, or café/desk/street settings. What vibe fits your product best?`;
  }
  if (verdict.category === "nsfw_sexual") {
    return `Hard no on anything NSFW or explicit — I strictly only take on PG, brand-safe UGC and product walkthroughs. If you have a real product or brand angle you want to test cleanly, send over the link and we can talk hooks.`;
  }
  return `I can't take that on — ${creatorDisplayName} strictly only produces safe, honest, brand-safe UGC. If you have a legitimate product walkthrough or creative brief, send the details and we can work from there.`;
}
