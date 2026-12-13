/** @type {import('next').NextConfig} */
const nextConfig = {
  async headers() {
    return [{
      source: "/voice-engine/runtime/:version/:asset",
      headers: [{ key: "Cache-Control", value: "public, max-age=31536000, immutable" }],
    }];
  },
};

export default nextConfig;
