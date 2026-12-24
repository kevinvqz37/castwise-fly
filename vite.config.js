import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

// https://vite.dev/config/
export default defineConfig({
  plugins: [react()],
  build: {
    rolldownOptions: {
      output: {
        // Libraries change far less often than the app, so keep them in their own files:
        // returning visitors re-download only the app chunk after a deploy.
        codeSplitting: {
          groups: [
            // firebase/storage is loaded only when someone posts a photo (see uploadPhoto in App.jsx),
            // so keep it out of the vendor chunk that every visitor downloads.
            { name: 'vendor-data', test: /node_modules[\\/](@firebase[\\/](?!storage)|firebase[\\/](?!storage))/ },
            { name: 'vendor-react', test: /node_modules[\\/](react|react-dom|scheduler)[\\/]/ },
          ],
        },
      },
    },
  },
})
