-- The roles of the throw-away test PostgreSQL (see docker-compose.test.yml and .github/workflows/ci.yml).
-- Run ONCE, as the SUPERUSER of that disposable instance (POSTGRES_USER=postgres): docker-compose.test.yml mounts this file into
-- /docker-entrypoint-initdb.d, and the CI job runs it with psql.
--
--   postgres   superuser     TEST_ADMIN_DATABASE_URL: creates and drops the temporary databases and roles of the few tests that
--                            need it (tests/support/admin.js)
--   hr_test    restricted    TEST_DATABASE_URL: owns the one database hr_test and nothing else. No superuser, no CREATEDB, no
--                            CREATEROLE, no replication, no BYPASSRLS, so the integration tests run with realistic rights. A test
--                            that needs more must say so and use TEST_ADMIN_DATABASE_URL; this role is never elevated.
--
-- The password is the throw-away value of this container (it listens on 127.0.0.1 / the CI runner only, and its data disappears).
CREATE ROLE hr_test LOGIN PASSWORD 'hr_test' NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
CREATE DATABASE hr_test OWNER hr_test;
