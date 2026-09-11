/** Next embeds these values during compilation, including server bundles. */
export function isLocalEdition(): boolean {
  return (
    process.env.NEXT_PUBLIC_MARKARTLAND_DEPLOYMENT === "local" ||
    process.env.NEXT_PUBLIC_MARKARTLAND_EDITION === "trial"
  );
}
