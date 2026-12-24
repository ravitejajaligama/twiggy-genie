import { useState } from "react";
import { ALLERGENS, CITIES, DIETS, type User } from "./api.ts";

export interface ProfileDraft { diet: string; allergens: string[]; city: string; address_line: string; budget: number | null; lat?: number; lng?: number }
export const draftFrom = (u?: User): ProfileDraft => u
  ? { diet: u.diet, allergens: u.allergens, city: u.city, address_line: u.address_line, budget: u.budget, lat: u.lat, lng: u.lng }
  : { diet: "veg", allergens: [], city: "Bengaluru", address_line: "", budget: 500 };

export function ProfileFields({ value, onChange }: { value: ProfileDraft; onChange: (v: ProfileDraft) => void }) {
  const [located, setLocated] = useState("");
  const set = (patch: Partial<ProfileDraft>) => onChange({ ...value, ...patch });
  const extras = value.allergens.filter((a) => !ALLERGENS.some(([k]) => k === a));
  const locate = () => navigator.geolocation?.getCurrentPosition(
    ({ coords }) => { set({ lat: coords.latitude, lng: coords.longitude }); setLocated("Delivery times now use your location."); },
    () => setLocated("Location is not available, so times are measured from the city centre."));
  return (
    <>
      <fieldset>
        <legend>Diet</legend>
        <div className="choices">
          {DIETS.map(([key, name]) => (
            <label key={key}><input type="radio" name="diet" checked={value.diet === key} onChange={() => set({ diet: key })} /><span>{name}</span></label>
          ))}
        </div>
      </fieldset>
      <fieldset>
        <legend>Allergies</legend>
        <div className="choices">
          {ALLERGENS.map(([key, name]) => (
            <label key={key}>
              <input type="checkbox" checked={value.allergens.includes(key)}
                onChange={(e) => set({ allergens: e.target.checked ? [...value.allergens, key] : value.allergens.filter((a) => a !== key) })} />
              <span>{name}</span>
            </label>
          ))}
          {extras.map((a) => <label key={a}><input type="checkbox" checked onChange={() => set({ allergens: value.allergens.filter((x) => x !== a) })} /><span>{a}</span></label>)}
        </div>
        <p className="hint">Genie can never add a dish with these, whatever is said in the chat.</p>
      </fieldset>
      <div className="pair">
        <label className="field">City
          <select value={value.city} onChange={(e) => set({ city: e.target.value, lat: undefined, lng: undefined })}>{CITIES.map((c) => <option key={c}>{c}</option>)}</select>
        </label>
        <label className="field">Usual budget (₹)
          <input type="number" inputMode="numeric" min={50} max={100000} value={value.budget ?? ""} placeholder="None" onChange={(e) => set({ budget: e.target.value ? Number(e.target.value) : null })} />
        </label>
      </div>
      <label className="field">Delivery address
        <input required minLength={3} maxLength={200} autoComplete="street-address" value={value.address_line} placeholder="Flat, street, area" onChange={(e) => set({ address_line: e.target.value })} />
      </label>
      <p className="hint"><button type="button" className="link" onClick={locate}>Use my location for delivery times</button> {located}</p>
    </>
  );
}
