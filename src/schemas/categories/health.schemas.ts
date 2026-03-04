import { Schema } from 'mongoose';

export const MedicalConditionSchema = new Schema({
    name: String,
    description: String,
    image_url: String,
    symptoms: [String],
    causes: [String],
    risk_factors: [String],
    treatments: [String],
    prevention: [String],
    affected_body_parts: [String],
    icd_code: String,
    severity: String,
    is_chronic: Boolean,
    is_contagious: Boolean,
    specialist: String,
    url: String,
});

export const DrugSchema = new Schema({
    name: String,
    generic_name: String,
    brand_names: [String],
    description: String,
    image_url: String,
    drug_class: String,
    uses: [String],
    side_effects: [String],
    dosage_forms: [String],
    interactions: [String],
    contraindications: [String],
    manufacturer: String,
    prescription_required: Boolean,
    schedule: String,
    url: String,
});
