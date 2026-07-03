# Use the official Node.js 20 image as the runtime base.
FROM node:20

# Run the application from a dedicated working directory.
WORKDIR /usr/local/app

# Enable production behavior for Node.js and dependencies.
ENV NODE_ENV=production

# Fly.io checks that the app listens on 0.0.0.0 at the configured internal port.
ENV HOST=0.0.0.0
ENV PORT=3000

# Copy only dependency manifests first to keep Docker layer caching effective.
COPY package*.json ./

# Install locked production dependencies without dev packages.
RUN npm ci --omit=dev

# Copy the application source and documentation needed at runtime.
COPY server.js README.md LICENSE ./

# Document the HTTP port exposed by the relay service.
EXPOSE 3000

# Drop root privileges before starting the server.
USER node

# Start the relay service.
CMD [ "node", "server.js" ]
