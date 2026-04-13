select id, type, target from locations order by id;
select id, location_id, status, last_discovery_at, result from location_update_log order by id desc limit 20;
select entity_ref, errors from refresh_state where errors is not null and errors <> '' order by entity_ref;