import path from 'node:path'
import type { NextConfig } from 'next'
const config:NextConfig={distDir:process.env.VIGIL_BUILD_DIR || ".next",turbopack:{root:path.resolve(process.cwd(),'..')}}
export default config
