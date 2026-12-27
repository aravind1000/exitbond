-- Disposable Compose bootstrap only. Production uses separate audited role provisioning.
CREATE ROLE exitbond_app LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;
CREATE ROLE exitbond_worker LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;
CREATE ROLE exitbond_identity LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;
DO $$BEGIN
 EXECUTE format('ALTER ROLE exitbond_app PASSWORD %L',pg_read_file('/run/exitbond-secrets/app-password'));
 EXECUTE format('ALTER ROLE exitbond_worker PASSWORD %L',pg_read_file('/run/exitbond-secrets/worker-password'));
 EXECUTE format('ALTER ROLE exitbond_identity PASSWORD %L',pg_read_file('/run/exitbond-secrets/identity-password'));
END$$;
CREATE DATABASE keycloak OWNER exitbond_identity;
