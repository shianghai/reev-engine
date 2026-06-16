/**
 * Category schemas — barrel re-export from domain-specific files.
 *
 * Domain groupings:
 *   entertainment  — Movie, TVShow, Music, Podcast, VideoGame, Book, Anime
 *   people         — Person, Athlete
 *   places         — Place, Country, TouristAttraction
 *   organizations  — Organization, GovernmentEntity
 *   commerce       — Product, FashionItem, Stock, Cryptocurrency
 *   food           — Recipe, Restaurant
 *   media          — NewsArticle, SocialMediaProfile, SocialMediaPost, Artwork
 *   education      — Course, AcademicPaper
 *   health         — MedicalCondition, Drug
 *   events         — Event, SportEvent
 *   science        — Animal, Plant, ChemicalElement, Weather
 *   tech           — Software, Hardware
 *   services       — Vehicle, RealEstate, JobListing, Hotel, Flight
 *   legal          — LegalDocument
 *   web            — Google
 */

export { MovieSchema, TVShowSchema, MusicSchema, PodcastSchema, VideoGameSchema, BookSchema, AnimeSchema } from './entertainment.schemas.js';
export { PersonSchema, AthleteSchema } from './people.schemas.js';
export { PlaceSchema, CountrySchema, TouristAttractionSchema } from './places.schemas.js';
export { OrganizationSchema, GovernmentEntitySchema } from './organizations.schemas.js';
export { ProductSchema, FashionItemSchema, StockSchema, CryptocurrencySchema } from './commerce.schemas.js';
export { RecipeSchema, RestaurantSchema } from './food.schemas.js';
export { NewsArticleSchema, SocialMediaProfileSchema, SocialMediaPostSchema, ArtworkSchema } from './media.schemas.js';
export { CourseSchema, AcademicPaperSchema } from './education.schemas.js';
export { MedicalConditionSchema, DrugSchema } from './health.schemas.js';
export { EventSchema, SportEventSchema } from './events.schemas.js';
export { AnimalSchema, PlantSchema, ChemicalElementSchema, WeatherSchema } from './science.schemas.js';
export { SoftwareSchema, HardwareSchema } from './tech.schemas.js';
export { VehicleSchema, RealEstateSchema, JobListingSchema, HotelSchema, FlightSchema } from './services.schemas.js';
export { LegalDocumentSchema } from './legal.schemas.js';
export { GoogleSchema } from './web.schemas.js';
