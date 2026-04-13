select current_database();
select tablename from pg_tables where schemaname='public' order by tablename;