#!/bin/sh
set -eu
psql --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" --set ON_ERROR_STOP=1 <<'SQL'
SELECT 'CREATE DATABASE alcovia_test OWNER alcovia'
WHERE NOT EXISTS (SELECT FROM pg_database WHERE datname = 'alcovia_test')\gexec
SQL
