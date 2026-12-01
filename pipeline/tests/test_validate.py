import pytest

import validate as v


def ok(x, method="m"):
    return {"value": x, "status": "ok", "tier": "observed", "method": method}


MISSING = {"value": None, "status": "missing", "tier": "observed", "method": "m"}
METHODS = {"m": {"description": "test method", "inputs": [{"source": "test"}], "as_of": "2025"}}


def sample():
    wages = {"as_of": "2025-05", "methods": METHODS, "metros": {
        "35620": {"name": "New York", "hourly_median": ok(29.53), "hourly_mean": ok(41.5), "employment": ok(1.0)},
        "41980": {"name": "San Juan-Bayamon", "hourly_median": ok(14.15), "hourly_mean": ok(19.0), "employment": ok(1.0)},
    }}
    rent = {"as_of": "2025", "methods": METHODS, "metros": {
        "35620": {"name": "New York", "all_units": ok(1932), "one_bedroom": ok(1774), "two_bedroom": ok(1997)},
        "41980": {"name": "San Juan-Bayamón", "all_units": ok(639), "one_bedroom": MISSING, "two_bedroom": ok(581)},
    }}
    gas = {"as_of": "2026-10", "methods": METHODS, "metros": {
        "35620": {"eia_area": "New York City", "price_per_gallon": ok(4.27)},
    }}
    return wages, rent, gas


def refs():
    return {
        "bls_oews_hourly_median": {"values": {"35620": 29.53, "41980": 14.15}},
        "census_b25064": {"values": {"35620": 1932, "41980": 639}},
        "eia_html": {"period": "Oct-26", "values": {"35620": 4.27}},
    }


def test_structure_ok_and_detects_problems():
    wages, rent, gas = sample()
    assert v.check_structure("rent", rent, list(v.RENT_KEYS)) == []
    rent["metros"]["35620"]["all_units"] = {"value": 5, "status": "missing"}
    rent["metros"]["123"] = rent["metros"].pop("41980")
    del rent["as_of"]
    errs = v.check_structure("rent", rent, list(v.RENT_KEYS))
    assert any("as_of" in e for e in errs)
    assert any("mismatch" in e for e in errs)
    assert any("5-digit" in e for e in errs)


def test_alignment():
    wages, rent, gas = sample()
    assert v.check_alignment(wages, rent, gas) == []
    gas["metros"]["99999"] = gas["metros"]["35620"]
    del rent["metros"]["41980"]
    errs = v.check_alignment(wages, rent, gas)
    assert len(errs) == 2


def test_ranges_warn_not_error():
    wages, rent, gas = sample()
    assert v.check_ranges(wages, rent, gas) == []
    gas["metros"]["35620"]["price_per_gallon"] = ok(12.0)
    assert len(v.check_ranges(wages, rent, gas)) == 1


@pytest.mark.parametrize("released, n_errors", [
    ("2026-11-03", 0), ("2026-11-01", 0), ("2026-10-31", 1), ("11/3/2026", 1), (None, 1),
])
def test_gas_released(released, n_errors):
    _, _, gas = sample()
    if released is not None:
        gas["released"] = released
    assert len(v.check_gas_released(gas)) == n_errors


def test_references_match_and_mismatch():
    wages, rent, gas = sample()
    errs, checked = v.check_references(wages, rent, gas, refs())
    assert errs == []
    assert checked["35620"] == {"wage", "rent", "gas"}
    r = refs()
    r["census_b25064"]["values"]["35620"] = 1900
    r["eia_html"]["period"] = "Sep-26"
    errs, _ = v.check_references(wages, rent, gas, r)
    assert any("rent 35620" in e for e in errs)
    assert any("reference period" in e for e in errs)


def test_missing_references_is_error():
    wages, rent, gas = sample()
    errs, _ = v.check_references(wages, rent, gas, {})
    assert len(errs) == 3


def test_null_vs_value_mismatch():
    errs, _ = v.compare({"1": None}, {"1": 5.0}, 0.01)
    assert errs


def test_report_rows_completeness_and_hours():
    wages, rent, gas = sample()
    _, checked = v.check_references(wages, rent, gas, refs())
    rows = {r["cbsa"]: r for r in v.report_rows(wages, rent, gas, checked)}
    ny, sj = rows["35620"], rows["41980"]
    assert ny["measures_missing"] == ""
    assert ny["hours_rent_all_units"] == round(1932 / 29.53, 2)
    assert ny["hours_per_gallon"] == round(4.27 / 29.53, 2)
    assert sj["measures_missing"] == "rent_1br;gas"
    assert sj["hours_per_gallon"] is None
    assert sj["gas_as_of"] == ""
    assert sj["name"] == "San Juan-Bayamón"  # ACS name preferred


def test_bls_series_id():
    assert v.bls_series_id("35620") == "OEUM003562000000000000008"
    assert len(v.bls_series_id("10180")) == 25


def test_parse_bls_response():
    payload = {"status": "REQUEST_SUCCEEDED", "Results": {"series": [
        {"seriesID": "OEUM003562000000000000008", "data": [{"year": "2025", "period": "A01", "value": "29.53"}]},
        {"seriesID": "OEUM001018000000000000008", "data": []},
        {"seriesID": "OEUM001234500000000000008", "data": [{"year": "2025", "period": "A01", "value": "-"}]},
    ]}}
    assert v.parse_bls_response(payload, "2025") == {"35620": 29.53, "10180": None, "12345": None}


def test_parse_bls_limit_raises():
    import pytest
    with pytest.raises(RuntimeError):
        v.parse_bls_response({"status": "REQUEST_NOT_PROCESSED", "message": ["daily threshold"]}, "2025")


def test_parse_eia_html():
    html = ("<tr><th>May-26</th><th>Jun-26</th><th>Jul-26</th><th>Aug-26</th><th>Sep-26</th><th>Oct-26</th></tr>"
            "<tr><td>New York</td><td>1</td><td>1</td><td>1</td><td>1</td><td>1</td><td>4.324</td></tr>"
            "<tr><td>Cities&nbsp;</td></tr>"
            "<tr><td>Boston</td><td>4.4</td><td>4.1</td><td>3.9</td><td>4.0</td><td>4.2</td><td>4.266</td></tr>"
            "<tr><td>New York City</td><td>4.4</td><td>4.0</td><td>3.9</td><td>4.0</td><td>4.3</td><td>4.270</td></tr>"
            "<tr><td>Seattle</td><td>4.4</td><td>4.0</td><td>3.9</td><td>4.0</td><td>4.3</td><td>NA</td></tr>")
    month, vals = v.parse_eia_html(html)
    assert month == "Oct-26"
    assert vals["Boston"] == 4.266
    assert vals["New York City"] == 4.27  # not the state row
    assert vals["Seattle"] is None


def test_structure_requires_tier_and_method():
    wages, rent, gas = sample()
    rent["metros"]["35620"]["all_units"].pop("tier")
    rent["metros"]["35620"]["one_bedroom"]["method"] = "undefined_method"
    rent["metros"]["41980"]["all_units"]["tier"] = "guessed"
    errs = v.check_structure("rent", rent, list(v.RENT_KEYS))
    assert any("35620.all_units: missing or invalid tier" in e for e in errs)
    assert any("not defined in methods table" in e for e in errs)
    assert any("'guessed'" in e for e in errs)


def test_structure_requires_complete_methods_table():
    wages, rent, gas = sample()
    rent["methods"] = {"m": {"description": "", "inputs": [], "as_of": ""}}
    errs = v.check_structure("rent", rent, list(v.RENT_KEYS))
    assert any("missing description" in e for e in errs)
    assert any("missing inputs" in e for e in errs)
    assert any("missing as_of" in e for e in errs)
    del rent["methods"]
    assert any("missing methods table" in e for e in v.check_structure("rent", rent, list(v.RENT_KEYS)))


def owner_sample():
    return {"as_of": "2025", "methods": METHODS, "metros": {
        "35620": {"name": "New York", "home_value": dict(ok(691700), moe=5263),
                  "owner_cost_with_mortgage": dict(ok(3441), moe=23)},
        "41980": {"name": "San Juan", "home_value": dict(ok(150000), moe=4000),
                  "owner_cost_with_mortgage": {"value": None, "moe": None, "status": "top_coded",
                                               "tier": "observed", "method": "m"}},
    }}


def test_owner_alignment_ranges_and_reference():
    wages, rent, gas = sample()
    owner = owner_sample()
    assert v.check_alignment(wages, rent, gas, owner) == []
    assert v.check_structure("owner", owner, list(v.OWNER_KEYS)) == []
    assert v.check_ranges(wages, rent, gas, owner) == []
    r = refs()
    r["census_b25097"] = {"values": {"35620": 691700, "41980": 150000}}
    errs, checked = v.check_references(wages, rent, gas, r, owner)
    assert errs == [] and "home_value" in checked["35620"]
    r["census_b25097"]["values"]["35620"] = 700000
    errs, _ = v.check_references(wages, rent, gas, r, owner)
    assert any("home_value 35620" in e for e in errs)
    del owner["metros"]["41980"]
    assert any("owner/wage metro mismatch" in e for e in v.check_alignment(wages, rent, gas, owner))


def test_owner_range_warning():
    wages, rent, gas = sample()
    owner = owner_sample()
    owner["metros"]["35620"]["owner_cost_with_mortgage"]["value"] = 9000
    assert any("owner_cost_with_mortgage=9000" in w for w in v.check_ranges(wages, rent, gas, owner))


def test_report_rows_with_owner():
    wages, rent, gas = sample()
    _, checked = v.check_references(wages, rent, gas, refs())
    rows = {r["cbsa"]: r for r in v.report_rows(wages, rent, gas, checked, owner_sample())}
    assert rows["35620"]["owner_cost_with_mortgage"] == 3441
    assert rows["35620"]["hours_owner_cost"] == round(3441 / 29.53, 2)
    assert rows["41980"]["measures_missing"] == "rent_1br;gas;owner_cost"  # top-coded counts as no value
    assert "home_value" not in v.report_rows(wages, rent, gas, checked)[0]  # owner columns only when given


def grocery_sample():
    return {"as_of": "2026-10", "reference_period": "October 2026",
            "methods": {"bls_ap_milk": {"description": "milk", "inputs": [{"source": "bls_ap"}], "as_of": "2026-10"}},
            "items": {"milk": {"label": "Milk", "unit": "gallon", "quantity": 1, "series": "APU0000709112",
                               "value": 4.101, "status": "ok", "tier": "observed", "method": "bls_ap_milk"}}}


def test_check_national_structure():
    g = grocery_sample()
    assert v.check_national("groceries", g) == []
    g["items"]["milk"].pop("tier")
    assert any("tier" in e for e in v.check_national("groceries", g))
    assert any("no items" in e for e in v.check_national("groceries", {**grocery_sample(), "items": {}}))


def test_grocery_reference_and_ranges():
    g = grocery_sample()
    ref = {"bls_ap_flat": {"values": {"APU0000709112": {"as_of": "2026-10", "value": 4.101}}}}
    assert v.check_grocery_reference(g, ref) == ([], 1)
    ref["bls_ap_flat"]["values"]["APU0000709112"]["value"] = 4.2
    assert any("ours=4.101" in e for e in v.check_grocery_reference(g, ref)[0])
    ref["bls_ap_flat"]["values"]["APU0000709112"] = {"as_of": "2026-09", "value": 4.101}
    assert any("month 2026-10 but reference has 2026-09" in e for e in v.check_grocery_reference(g, ref)[0])
    assert v.check_grocery_reference(g, {})[0]  # no reference is an error
    assert v.check_grocery_ranges(g) == []
    g["items"]["milk"]["value"] = 45.0
    assert v.check_grocery_ranges(g)


def test_check_usda_tfp():
    import validate
    m = {"t": {"description": "d", "inputs": [{"source": "usda_tfp"}], "as_of": "2026-10"}}
    tfp = {"as_of": "2026-10", "methods": m,
           "reference_family_monthly": {"value": 1024.6, "status": "ok", "tier": "observed", "method": "t"},
           "members_monthly": {"a": 319.1, "b": 254.2, "c": 209.3, "d": 242.0}}
    assert validate.check_usda_tfp(tfp) == ([], [])
    tfp["members_monthly"]["a"] = 300
    assert "members sum" in validate.check_usda_tfp(tfp)[0][0]
    tfp["reference_family_monthly"]["value"] = 99
    assert validate.check_usda_tfp(tfp)[1]
