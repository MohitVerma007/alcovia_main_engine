FROM node:22-alpine
WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci
COPY . .
# Package scripts use Node's --env-file flag; runtime values are injected by Compose/deployment.
RUN touch .env

EXPOSE 3000
CMD ["npm", "start"]
