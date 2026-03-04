import { Schema } from 'mongoose';

export const PersonSchema = new Schema({
    name: String,
    full_name: String,
    description: String,
    biography: String,
    image_url: String,
    thumbnail_url: String,
    birth_date: String,
    death_date: String,
    birth_place: String,
    nationality: String,
    gender: String,
    occupation: [String],
    known_for: [String],
    website_url: String,
    social_media: {
        twitter: String,
        instagram: String,
        facebook: String,
        linkedin: String,
    },
});

export const AthleteSchema = new Schema({
    name: String,
    full_name: String,
    description: String,
    image_url: String,
    thumbnail_url: String,
    sport: String,
    team: String,
    position: String,
    nationality: String,
    birth_date: String,
    height_cm: Number,
    weight_kg: Number,
    career_start: String,
    achievements: [String],
    stats: { type: Schema.Types.Mixed },
    social_media: {
        twitter: String,
        instagram: String,
    },
});
