select entity_ref, errors from refresh_state where errors is not null and errors <> '' order by entity_ref;
select entity_ref from refresh_state where entity_ref like '%team-orchid%' order by entity_ref;
select entity_ref, location_key from refresh_state order by entity_ref;
