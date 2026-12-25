export const DEFAULT_ENDPOINT = "https://openrouter.ai/api/v1/images";

// FORGE_PROVIDER_URL overrides the images endpoint (tests); the credit endpoints sit beside it.
export const providerEndpoint = (): string => process.env.FORGE_PROVIDER_URL || DEFAULT_ENDPOINT;

export type ImageRequest = { endpoint: string; body: object };

// The model's supported landscape and square aspect ratios (its endpoint record, read 2026-10-28).
// Portrait ratios are left out: no layout is portrait.
const RATIOS = { "1:1": 1, "4:3": 4 / 3, "3:2": 3 / 2, "16:9": 16 / 9, "21:9": 21 / 9 } as const;

export type AspectRatio = keyof typeof RATIOS;

// A cols x rows layout's own ratio when the model supports it, else the nearest supported one of
// the same shape, so the returned image's shape always matches the layout's price key.
export function aspectRatio(cols: number, rows: number): AspectRatio {
	if (cols < rows) throw new Error(`no aspect ratio for a ${cols}x${rows} layout`);
	if (cols === rows) return "1:1";
	const want = Math.log(cols / rows);
	const landscape = (Object.keys(RATIOS) as AspectRatio[]).filter((r) => r !== "1:1");
	const gap = (r: AspectRatio): number => Math.abs(Math.log(RATIOS[r]) - want);
	return landscape.reduce((best, r) => (gap(r) < gap(best) ? r : best));
}

export function imageRequest(prompt: string, references: Uint8Array[], ratio: AspectRatio): ImageRequest {
	const body: Record<string, unknown> = {
		model: "openai/gpt-5.4-image-2",
		prompt,
		n: 1,
		quality: "medium",
		aspect_ratio: ratio,
		provider: { only: ["openai"], allow_fallbacks: false },
	};
	if (references.length > 0) {
		body.input_references = references.map((r) => ({
			type: "image_url",
			image_url: {
				url: `data:image/png;base64,${Buffer.from(r).toString("base64")}`,
			},
		}));
	}
	return {
		endpoint: providerEndpoint(),
		body,
	};
}
