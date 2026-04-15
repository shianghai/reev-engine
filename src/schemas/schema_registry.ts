import type { Schema } from 'mongoose';
import {
    MovieSchema,
    TVShowSchema,
    MusicSchema,
    PodcastSchema,
    VideoGameSchema,
    BookSchema,
    AnimeSchema,
    PersonSchema,
    PlaceSchema,
    CountrySchema,
    OrganizationSchema,
    ProductSchema,
    RecipeSchema,
    RestaurantSchema,
    NewsArticleSchema,
    CourseSchema,
    AcademicPaperSchema,
    MedicalConditionSchema,
    DrugSchema,
    SportEventSchema,
    AthleteSchema,
    EventSchema,
    AnimalSchema,
    PlantSchema,
    ChemicalElementSchema,
    SoftwareSchema,
    HardwareSchema,
    VehicleSchema,
    RealEstateSchema,
    JobListingSchema,
    StockSchema,
    CryptocurrencySchema,
    HotelSchema,
    FlightSchema,
    TouristAttractionSchema,
    FashionItemSchema,
    ArtworkSchema,
    LegalDocumentSchema,
    GovernmentEntitySchema,
    WeatherSchema,
    SocialMediaProfileSchema,
    SocialMediaPostSchema,
    GoogleSchema,
} from './categories/index.js';
import type { CategoryKey } from '../types/ai.js';
import logger from '../utils/logger.js';

// ─── Registry Entry ──────────────────────────────────────────────────────────

interface SchemaRegistryEntry {
    schema: Schema;
    description: string;
    /** Whether this entry was loaded from a plugin (vs built-in) */
    dynamic?: boolean;
}

// ─── Schema Registry ─────────────────────────────────────────────────────────

const schemaRegistry: Record<CategoryKey, SchemaRegistryEntry> = {
    movie:               { schema: MovieSchema,              description: 'Films, movies, cinema' },
    tv_show:             { schema: TVShowSchema,             description: 'TV series, television shows, seasons, episodes' },
    music:               { schema: MusicSchema,              description: 'Songs, music tracks, albums, artists' },
    podcast:             { schema: PodcastSchema,            description: 'Podcasts, audio shows, episodes' },
    video_game:          { schema: VideoGameSchema,          description: 'Video games, PC/console/mobile games' },
    book:                { schema: BookSchema,               description: 'Books, novels, publications, literature' },
    anime:               { schema: AnimeSchema,              description: 'Anime, Japanese animation and manga' },
    person:              { schema: PersonSchema,             description: 'People, celebrities, public figures, biographies' },
    place:               { schema: PlaceSchema,              description: 'Places, locations, businesses, landmarks' },
    country:             { schema: CountrySchema,            description: 'Countries, nations, territories' },
    organization:        { schema: OrganizationSchema,       description: 'Companies, organizations, corporations, NGOs' },
    product:             { schema: ProductSchema,            description: 'Consumer products, goods, merchandise' },
    recipe:              { schema: RecipeSchema,             description: 'Recipes, cooking instructions, food preparation' },
    restaurant:          { schema: RestaurantSchema,         description: 'Restaurants, eateries, food establishments' },
    news_article:        { schema: NewsArticleSchema,        description: 'News articles, journalism, press coverage' },
    course:              { schema: CourseSchema,             description: 'Online courses, educational programs, tutorials' },
    academic_paper:      { schema: AcademicPaperSchema,      description: 'Academic papers, research, scientific publications' },
    medical_condition:   { schema: MedicalConditionSchema,   description: 'Medical conditions, diseases, health issues' },
    drug:                { schema: DrugSchema,               description: 'Medications, pharmaceuticals, drugs' },
    sport_event:         { schema: SportEventSchema,         description: 'Sports events, matches, games, competitions' },
    athlete:             { schema: AthleteSchema,            description: 'Athletes, sports players, sportspeople' },
    event:               { schema: EventSchema,              description: 'Events, concerts, festivals, conferences' },
    animal:              { schema: AnimalSchema,             description: 'Animals, wildlife, species' },
    plant:               { schema: PlantSchema,              description: 'Plants, flowers, trees, vegetation' },
    chemical_element:    { schema: ChemicalElementSchema,    description: 'Chemical elements, periodic table entries' },
    software:            { schema: SoftwareSchema,           description: 'Software applications, programs, apps' },
    hardware:            { schema: HardwareSchema,           description: 'Hardware devices, electronics, gadgets' },
    vehicle:             { schema: VehicleSchema,            description: 'Vehicles, cars, motorcycles, trucks' },
    real_estate:         { schema: RealEstateSchema,         description: 'Real estate, properties, homes, apartments' },
    job_listing:         { schema: JobListingSchema,         description: 'Job listings, employment, career opportunities' },
    stock:               { schema: StockSchema,              description: 'Stocks, equities, market securities' },
    cryptocurrency:      { schema: CryptocurrencySchema,     description: 'Cryptocurrencies, digital currencies, tokens' },
    hotel:               { schema: HotelSchema,              description: 'Hotels, lodging, accommodations' },
    flight:              { schema: FlightSchema,             description: 'Flights, air travel, airline routes' },
    tourist_attraction:  { schema: TouristAttractionSchema,  description: 'Tourist attractions, sightseeing, landmarks' },
    fashion_item:        { schema: FashionItemSchema,        description: 'Fashion, clothing, apparel, accessories' },
    artwork:             { schema: ArtworkSchema,            description: 'Art, paintings, sculptures, creative works' },
    legal_document:      { schema: LegalDocumentSchema,      description: 'Legal documents, court cases, laws, regulations' },
    government_entity:   { schema: GovernmentEntitySchema,   description: 'Government entities, agencies, departments' },
    weather:             { schema: WeatherSchema,            description: 'Weather data, forecasts, climate information' },
    social_media_profile: { schema: SocialMediaProfileSchema, description: 'Social media profiles, user accounts' },
    social_media_post:   { schema: SocialMediaPostSchema,    description: 'Social media posts, tweets, updates' },
    google:              { schema: GoogleSchema,             description: 'General web page, search result (fallback)' },
};

// ─── Helpers ─────────────────────────────────────────────────────────────────

/**
 * Extract field names and types from a Mongoose schema for AI prompting.
 */
export function getSchemaFields(schema: Schema): Record<string, string | Record<string, string>> {
    const fields: Record<string, string | Record<string, string>> = {};

    for (const [key, pathObj] of Object.entries(schema.paths)) {
        if (key === '_id' || key === '__v') continue;

        if (key.includes('.')) {
            const parts = key.split('.');
            let current: Record<string, unknown> = fields;
            for (let i = 0; i < parts.length - 1; i++) {
                const part = parts[i]!;
                if (typeof current[part] !== 'object' || current[part] === null) {
                    current[part] = {};
                }
                current = current[part] as Record<string, unknown>;
            }
            current[parts[parts.length - 1]!] = (pathObj as { instance?: string }).instance || 'Mixed';
        } else {
            fields[key] = (pathObj as { instance?: string }).instance || 'Mixed';
        }
    }

    return fields;
}

/**
 * Get a compact category → description map for the classification prompt.
 */
export function getCategoryList(): Record<CategoryKey, string> {
    const list: Record<string, string> = {};
    for (const [key, entry] of Object.entries(schemaRegistry)) {
        list[key] = entry.description;
    }
    return list as Record<CategoryKey, string>;
}

/**
 * Get the field definitions for a specific category.
 */
export function getCategoryFields(categoryKey: CategoryKey): Record<string, string | Record<string, string>> | null {
    const entry = schemaRegistry[categoryKey];
    if (!entry) return null;
    return getSchemaFields(entry.schema);
}

/**
 * Get all valid category keys.
 */
export function getCategoryKeys(): CategoryKey[] {
    return Object.keys(schemaRegistry) as CategoryKey[];
}

// ─── Dynamic Registration ────────────────────────────────────────────────────

/**
 * Register a schema at runtime (used by the plugin system).
 * Will not overwrite built-in schemas.
 */
export function registerSchema(key: string, schema: Schema, description: string): boolean {
    if (schemaRegistry[key] && !schemaRegistry[key].dynamic) {
        logger.warn({ key }, 'Cannot overwrite built-in schema');
        return false;
    }
    schemaRegistry[key] = { schema, description, dynamic: true };
    logger.debug({ key }, 'Schema registered dynamically');
    return true;
}

/**
 * Unregister a dynamically-loaded schema.
 * Built-in schemas cannot be unregistered.
 */
export function unregisterSchema(key: string): boolean {
    const entry = schemaRegistry[key];
    if (!entry) return false;
    if (!entry.dynamic) {
        logger.warn({ key }, 'Cannot unregister built-in schema');
        return false;
    }
    delete schemaRegistry[key];
    logger.debug({ key }, 'Schema unregistered');
    return true;
}

/**
 * Remove all dynamically-loaded schemas (preserves built-ins).
 */
export function clearDynamicSchemas(): void {
    for (const key of Object.keys(schemaRegistry)) {
        if (schemaRegistry[key]?.dynamic) {
            delete schemaRegistry[key];
        }
    }
    logger.debug('All dynamic schemas cleared');
}

/**
 * Check if a schema key is registered.
 */
export function isRegistered(key: string): boolean {
    return key in schemaRegistry;
}

/**
 * Runtime validation: check if a string is a valid registered category key.
 */
export function isValidCategoryKey(key: string): boolean {
    return key in schemaRegistry;
}

export default schemaRegistry;
