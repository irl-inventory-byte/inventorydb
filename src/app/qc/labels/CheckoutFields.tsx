import type { Checkout, Officer } from "./model";

export const emptyCheckout: Checkout = { role: "FO", personId: "", name: "", location: "" };

export function CheckoutFields({
  value,
  officers,
  locations,
  onChange,
  nameError,
  locationError,
}: {
  value: Checkout;
  officers: Officer[];
  locations: string[];
  onChange: (next: Checkout) => void;
  nameError: string;
  locationError: string;
}) {
  const choices = officers.filter(p => p.role === value.role.toLowerCase());
  return (
    <div className="qh-two qh-checkout">
      <div className="qh-field">
        <div className="qh-label-row">
          <label htmlFor="qh-officer">
            FO / IFO name <i>*</i>
          </label>
          <div className="qh-seg dark" role="group" aria-label="Officer type">
            {(["FO", "IFO"] as const).map((role) => (
              <button
                type="button"
                key={role}
                aria-pressed={value.role === role}
                onClick={() => {
                  if (value.role !== role)
                    onChange({ ...value, role, personId: "", name: "" });
                }}
              >
                {role}
              </button>
            ))}
          </div>
        </div>
        <div className={`qh-prefix ${nameError ? "bad" : ""}`}>
          <span>{value.role} -</span>
          <select
            required
            id="qh-officer"
            value={value.personId}
            aria-invalid={!!nameError}
            aria-describedby={nameError ? "qh-officer-error" : undefined}
            onChange={(e) => {
              const officer = choices.find(p => p.id === e.target.value);
              onChange({ ...value, personId: officer?.id ?? "", name: officer?.name ?? "" });
            }}
          >
            <option value="">{choices.length ? `Select ${value.role} name` : `No active ${value.role}s`}</option>
            {choices.map(p => (
              <option key={p.id} value={p.id}>
                {p.name}{p.city ? ` · ${p.city}` : ""}
              </option>
            ))}
          </select>
        </div>
        {nameError && (
          <p className="err" id="qh-officer-error">
            {nameError}
          </p>
        )}
      </div>
      <div className="qh-field">
        <label htmlFor="qh-location">
          Checkout location <i>*</i>
        </label>
        <input
          id="qh-location"
          required
          list="qh-locations"
          maxLength={80}
          autoComplete="off"
          placeholder="Select or type location"
          value={value.location}
          aria-invalid={!!locationError}
          aria-describedby={locationError ? "qh-location-error" : undefined}
          onChange={(e) => onChange({ ...value, location: e.target.value })}
        />
        <datalist id="qh-locations">
          {locations.map((city) => (
            <option key={city} value={city} />
          ))}
        </datalist>
        {locationError && (
          <p className="err" id="qh-location-error">
            {locationError}
          </p>
        )}
      </div>
    </div>
  );
}
