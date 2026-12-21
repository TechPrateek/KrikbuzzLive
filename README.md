# Krikbuzz Live

A real-time cricket match centre with live ball-by-ball commentary, over predictions, and fan chat.

## How to run (Backend - Phase 1)

1. Go to the backend directory and install dependencies:
   ```bash
   cd backend
   npm install
   ```

2. Copy `.env.example` to `.env` and fill in your PostgreSQL `DATABASE_URL` and a `JWT_SECRET`:
   ```bash
   cp .env.example .env
   ```

3. Run database migrations and seed demo data:
   ```bash
   npm run migrate
   npm run seed
   ```

4. Start the development server:
   ```bash
   npm run dev
   ```

The server runs on `http://localhost:4000` by default.

## Test logins

| Role  | Email                  | Password  |
|-------|------------------------|-----------|
| Admin | `admin@krikbuzz.test`  | `Admin@123` |
| Fan   | `fan@krikbuzz.test`    | `Fan@123`   |
