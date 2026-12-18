# FiberPay image prompts (Nano Banana / Gemini image)

Paste each prompt as-is, one generation per file. Save the results to `packages/web/public/assets/img/` with the exact filename shown.
Tip: generate `hero-merchant.jpg` first, then attach it as a reference image to the other prompts and add: "Match the lighting, colour grade and film look of the attached image."

---

## 1. `hero-merchant.jpg` (portrait 3:4, about 1200×1600)

Used in: landing page hero, the large tall tile on the left. A small "₦1,600 received" chip sits over the bottom-right corner, so keep that area calm.

```
A photorealistic editorial lifestyle photograph in portrait 3:4 orientation. A Nigerian woman in her early thirties, the owner of a small, tidy, modern provisions shop, sits relaxed on a stool behind her light oak wooden counter. Her hands are clasped behind her head, elbows out, eyes gently closed, and she has a calm, satisfied half-smile, like someone enjoying a quiet moment after a busy morning of sales. She wears a soft powder-blue cotton button-up shirt with the sleeves rolled to the elbow, small gold stud earrings and natural hair pulled back neatly.

Behind her, slightly out of focus, are neat white wall shelves holding colourful packaged groceries: rice bags, tins, cereal boxes and bottled drinks, arranged in orderly rows. On the counter in front of her: a closed silver laptop on the left edge, a smartphone lying face down, and a small potted green plant. The wall behind the shelves is painted a muted slate blue.

Lighting: soft natural daylight from a large window on the left side of the frame, gentle shadows on the right side of her face, warm skin tones, no harsh highlights. Colour grade: clean and slightly cool, with off-white, soft blue, navy and light oak as the dominant colours, and low saturation on the product packaging so it doesn't distract.

Camera: shot at eye level on a 50mm lens at f/2.0, subject in the upper two-thirds of the frame, shallow depth of field, subtle 35mm film grain, crisp focus on her face. Composition leaves the bottom-right quarter of the image relatively plain (counter surface) for overlaid UI.

No text, no logos, no brand names on any packaging, no watermarks, no distorted hands, no extra fingers.
```

## 2. `counter-scan.jpg` (landscape 4:3, about 1600×1200)

Used in: landing page "How it works" section, next to the four steps.

```
A photorealistic editorial lifestyle photograph in landscape 4:3 orientation, at a small, modern café counter in Lagos. Shot over the shoulder of a young customer in their twenties wearing a navy knit sweater: their hand holds a smartphone up, angled toward a small printed QR stand card on the counter, as if scanning it to pay. The phone screen faces away from the camera, so the screen is not visible.

Across the counter, the café owner, a friendly Nigerian man in his forties with a short trimmed beard, wearing a crisp white shirt under a deep navy canvas apron, leans on the counter with both hands and smiles warmly at the customer.

The QR stand card is a small white acrylic tabletop sign with a plain, simple square pattern and absolutely no readable text or logos. On the light oak counter: a white ceramic coffee cup on a saucer, a small glass jar of pastries, and otherwise an uncluttered surface. The back wall is painted a soft cobalt blue with a single round pendant lamp hanging in the upper right, giving a gentle warm glow.

Lighting: bright, soft daylight from a front window, natural shadows, a calm premium atmosphere. Colour palette dominated by cobalt and navy blues, white and light oak, low saturation on everything else.

Camera: 35mm lens at f/2.2, the customer's shoulder and hand blurred in the foreground left, focus on the QR card and the owner's smile, shallow depth of field, subtle film grain, clean editorial look like a fintech brand campaign.

No text, no logos, no readable QR code, no watermarks, no distorted hands or fingers.
```

## 3. `signup-side.jpg` (tall portrait 3:4, about 1400×1860)

Used in: sign-up page right panel. A dark quote card and three small stat cards cover the bottom 35% of the image, so the subject must sit in the top 60%.

```
A photorealistic editorial portrait photograph in tall portrait orientation. A confident young Nigerian woman entrepreneur in her late twenties stands in the open doorway of her newly opened clothing boutique, arms loosely folded, looking slightly off-camera with a proud, relaxed smile. She wears a crisp white oversized shirt tucked into high-waisted navy trousers and minimal silver jewellery. Her hair is in neat shoulder-length braids.

Behind her, the boutique interior is softly out of focus: clean white walls, one accent wall painted a calm medium blue, a simple metal clothing rail with a few neatly spaced garments in neutral and blue tones, and a light wooden floor. Morning sunlight streams in from the left, casting long soft shadows across the floor.

Composition: she occupies the upper 60% of the frame, from head to mid-thigh. The bottom 35% of the image is a calm, low-detail area of the light wooden floor and soft shadow, with no important details, because UI cards will be overlaid there.

Colour grade: clean, bright and slightly cool, dominated by white, soft blue and navy, with natural warm skin tones. Shot on an 85mm lens at f/2.0, shallow depth of field, gentle 35mm film grain, high-end fintech brand campaign aesthetic.

No text, no shop signage, no logos, no watermarks, no distorted hands.
```

## 4. `login-side.jpg` (tall portrait 3:4, about 1400×1860)

Used in: login page right panel. A dark quote card covers the bottom 25%.

```
A photorealistic close-up still-life photograph in tall portrait orientation. On a light oak shop counter, a person's hands (warm brown skin, neat short nails, a simple silver ring) hold a modern smartphone tilted toward the camera. The phone screen shows only a smooth abstract gradient from deep navy to bright cobalt blue, with no text, numbers, icons or interface.

Next to the phone on the counter: a short curled paper receipt with no readable writing, a few scattered coins, and a small sprig of green leaves in a tiny glass vase. In the softly blurred background are shelves of a small shop with neatly arranged items in muted tones, and a wall painted soft slate blue.

Lighting: soft, directional window light from the upper left, gentle highlights on the phone edges, calm and trustworthy mood. Composition: hands and phone sit in the upper-middle part of the frame; the bottom 25% is a plain stretch of wooden counter surface with no detail, for an overlaid card.

Colour grade: cool and clean, dominated by navy, cobalt blue, white and light oak. Macro-style 60mm lens at f/2.8, shallow depth of field, subtle film grain, premium fintech editorial aesthetic.

No text anywhere, no readable receipt, no logos, no watermarks, no extra or distorted fingers.
```

## 5–8. `avatar-1.jpg` … `avatar-4.jpg` (square 1:1, 512×512)

Used in: the small overlapping avatar stack under the hero buttons, displayed at 34px, so faces must be centred and clear. Generate all four with the same base prompt, swapping the bracketed subject.

```
A photorealistic square studio headshot, 1:1 aspect ratio, of [SUBJECT]. Head and shoulders only, face centred in the frame and filling about 60% of it, looking directly at the camera with a warm, natural, friendly expression. Plain seamless studio background in a soft grey-blue (#DCE6FF), evenly lit with soft beauty-dish lighting from the front, gentle shadows, natural skin texture. Shot on an 85mm lens at f/4, sharp focus on the eyes, clean modern corporate portrait style, consistent colour grade with cool tones. No text, no logos, no watermarks, no jewellery that distracts.
```

- `avatar-1.jpg` [SUBJECT] = a Nigerian woman in her early thirties with a short natural afro, wearing a navy blazer over a white top
- `avatar-2.jpg` [SUBJECT] = a Nigerian man in his mid-forties with a neatly trimmed beard, wearing a light blue collared shirt
- `avatar-3.jpg` [SUBJECT] = a Ghanaian woman in her mid-twenties with long braids tied back, wearing a soft white knit top
- `avatar-4.jpg` [SUBJECT] = a Nigerian man in his fifties with short grey hair and thin rectangular glasses, wearing a dark navy polo shirt
