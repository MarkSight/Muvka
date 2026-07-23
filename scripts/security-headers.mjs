export function securityHeadersConfig() {
  return [
    {
      source: "/:path*",
      headers: [
        // CSP is now set per-request in middleware.ts with a nonce;
        // only static, nonce-independent headers remain here.
        { key: "X-Content-Type-Options", value: "nosniff" },
        { key: "X-Frame-Options", value: "DENY" },
        { key: "Referrer-Policy", value: "no-referrer" },
        {
          key: "Permissions-Policy",
          value: "camera=(), microphone=(), geolocation=(), payment=(), usb=()",
        },
      ],
    },
  ];
}
