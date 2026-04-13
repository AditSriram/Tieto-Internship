select count(*) as total from refresh_state;
select entity_ref, location_key from refresh_state order by entity_ref limit 100;
select entity_ref, errors from refresh_state where errors is not null and array_length(errors,1) > 0 limit 100;